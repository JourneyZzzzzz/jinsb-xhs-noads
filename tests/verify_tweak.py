#!/usr/bin/env python3
"""Offline verification for jinsb 2.0 multi-tweak plugin source (XHSNoAds + WBNoAds)."""
import argparse
import hashlib
import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SRC_DIR = ROOT / "source"
TWEAKS_DIR = SRC_DIR / "tweaks"
PUBLIC_DIR = ROOT / "public"
DOCS_DIR = ROOT / "docs"
INLINE_FILE = ROOT / "xhs-noads-repo.json"

# Matches jinsb Script.m fixed_make():
#   strchr(one ? "Bc" : "vBcCsSiIlLqQ@#*^", r)
ALWAYS_ONE_RETS = set("Bc")
ALWAYS_ZERO_RETS = set("vBcCsSiIlLqQ@#*^")


def parse_objc_type_tokens(encoding: str):
    """Split an ObjC method type encoding into [ret, arg0(self), arg1(_cmd), arg2, ...]."""
    tokens = []
    i = 0
    n = len(encoding)
    while i < n:
        while i < n and encoding[i].isdigit():
            i += 1
        if i >= n:
            break
        start = i
        while i < n and encoding[i] in "rnNoORV":
            i += 1
        if i >= n:
            break
        ch = encoding[i]
        if ch in "{[(":
            close = {"{": "}", "[": "]", "(": ")"}[ch]
            depth = 0
            while i < n:
                if encoding[i] == ch:
                    depth += 1
                elif encoding[i] == close:
                    depth -= 1
                    if depth == 0:
                        i += 1
                        break
                i += 1
        elif ch == "@":
            i += 1
            if i < n and encoding[i] == "?":
                i += 1
        elif ch == "^":
            i += 1
            if i < n and encoding[i] in "{[(":
                close = {"{": "}", "[": "]", "(": ")"}[encoding[i]]
                op = encoding[i]
                depth = 0
                while i < n:
                    if encoding[i] == op:
                        depth += 1
                    elif encoding[i] == close:
                        depth -= 1
                        if depth == 0:
                            i += 1
                            break
                    i += 1
            elif i < n:
                i += 1
        else:
            i += 1
        tokens.append(encoding[start:i])
    return tokens


def check_balanced(text: str, label: str, errors: list):
    depth = 0
    in_str = False
    for ch in text:
        if ch == '"':
            in_str = not in_str
        elif not in_str:
            if ch == "(":
                depth += 1
            elif ch == ")":
                depth -= 1
                if depth < 0:
                    errors.append(f"{label}: unmatched ')'")
                    return
    if in_str:
        errors.append(f"{label}: unclosed string literal")
    if depth != 0:
        errors.append(f"{label}: unbalanced parentheses (depth={depth})")


def check_js_delimiters(js: str, label: str, errors: list):
    """Lightweight lexer check for balanced (), {}, [] in JS (ignoring strings, templates, comments, regexes)."""
    stack = []
    pairs = {"(": ")", "{": "}", "[": "]"}
    closers = set(")}]")
    i = 0
    n = len(js)
    prev_sig = ""
    while i < n:
        ch = js[i]
        nxt = js[i + 1] if i + 1 < n else ""
        # Line comment
        if ch == "/" and nxt == "/":
            i = js.find("\n", i)
            if i == -1:
                break
            i += 1
            continue
        # Block comment
        if ch == "/" and nxt == "*":
            end = js.find("*/", i + 2)
            if end == -1:
                errors.append(f"{label}: unclosed block comment")
                return
            i = end + 2
            continue
        # Strings
        if ch in ("'", '"'):
            quote = ch
            i += 1
            while i < n:
                if js[i] == "\\":
                    i += 2
                    continue
                if js[i] == quote:
                    i += 1
                    break
                i += 1
            prev_sig = "s"
            continue
        # Template literal (handles simple ${...} nesting)
        if ch == "`":
            i += 1
            while i < n:
                if js[i] == "\\":
                    i += 2
                    continue
                if js[i] == "`":
                    i += 1
                    break
                if js[i] == "$" and i + 1 < n and js[i + 1] == "{":
                    # Track inner expression balance until matching }
                    i += 2
                    inner = 1
                    while i < n and inner > 0:
                        if js[i] in ("'", '"'):
                            q = js[i]
                            i += 1
                            while i < n:
                                if js[i] == "\\":
                                    i += 2
                                    continue
                                if js[i] == q:
                                    i += 1
                                    break
                                i += 1
                            continue
                        if js[i] == "{":
                            inner += 1
                        elif js[i] == "}":
                            inner -= 1
                        i += 1
                    continue
                i += 1
            prev_sig = "s"
            continue
        # Regex literal heuristic
        if ch == "/" and prev_sig in ("", "(", "[", "{", ",", "=", ":", "!", "&", "|", "?", ";", "\n"):
            i += 1
            in_cls = False
            while i < n:
                if js[i] == "\\":
                    i += 2
                    continue
                if js[i] == "[":
                    in_cls = True
                elif js[i] == "]":
                    in_cls = False
                elif js[i] == "/" and not in_cls:
                    i += 1
                    while i < n and js[i].isalpha():
                        i += 1
                    break
                i += 1
            prev_sig = "r"
            continue
        if ch in pairs:
            stack.append((ch, i))
            prev_sig = ch
        elif ch in closers:
            if not stack or pairs[stack[-1][0]] != ch:
                line = js.count("\n", 0, i) + 1
                errors.append(f"{label}: mismatched '{ch}' at line {line}")
                return
            stack.pop()
            prev_sig = ch
        elif not ch.isspace():
            prev_sig = ch
        i += 1
    if stack:
        op, pos = stack[-1]
        line = js.count("\n", 0, pos) + 1
        errors.append(f"{label}: unclosed '{op}' at line {line}")


def extract_tweak_hooks(js: str):
    """Parse ALWAYS_GROUPS, FILTER_GROUPS, direct hook(), and installHook() calls from tweak.js."""
    always_entries = re.findall(
        r'\[\s*"([^"]+)"\s*,\s*"([^"]+)"\s*,\s*([01])\s*\]', js
    )
    filter_entries = re.findall(
        r'\[\s*"([^"]+)"\s*,\s*"([^"]+)"\s*,\s*(\d+)\s*,\s*([A-Z0-9_]+)\s*\]', js
    )
    hook_entries = re.findall(
        r'(?:hook|installHook)\(\s*"([^"]+)"\s*,\s*"([^"]+)"', js
    )
    pref_keys = set(re.findall(r'pref\(\s*"([^"]+)"\s*\)', js))
    return always_entries, filter_entries, hook_entries, pref_keys


def eval_xhs_predicate_constants(js: str):
    """Reconstruct XHSNoAds NSPredicate strings identically to tweak.js for syntax checking."""
    def is_cls(name):
        return f'CAST(SELF, "NSString") BEGINSWITH "<{name}:"'

    def drop_cls(names):
        return " AND ".join(f"NOT ({is_cls(n)})" for n in names)

    def extract_array(var_name):
        m = re.search(rf"const\s+{var_name}\s*=\s*\[(.*?)\];", js, re.S)
        assert m, f"Missing {var_name}"
        return re.findall(r'"([^"]+)"', m.group(1))

    home_pure = extract_array("HOME_PURE_AD_CLASSES")
    search_pure = extract_array("SEARCH_PURE_AD_CLASSES")

    is_explore = f'(CAST(SELF, "NSString") BEGINSWITH "NoteId:" OR {is_cls("XYEXExploreNote")})'
    home_pred = " AND ".join([
        drop_cls(home_pure),
        f'(NOT ({is_explore}) OR (SELF.isAds == NO AND SELF.adsInfo == nil AND (SELF.isAdsNumber == nil OR SELF.isAdsNumber.intValue == 0)))',
        f'(NOT ({is_cls("XYEXLiveNote")}) OR (SELF.isAds == NO AND (SELF.isAdsNumber == nil OR SELF.isAdsNumber.intValue == 0)))',
        f'(NOT ({is_cls("XYEXLiveV2Note")}) OR (SELF.isAds == NO AND SELF.adsInfo == nil AND (SELF.isAdsNumber == nil OR SELF.isAdsNumber.intValue == 0)))',
        f'(NOT ({is_cls("XYPHFeedNote")}) OR (SELF.adsInfo == nil AND SELF.adInfo == nil AND (SELF.isAdsNumber == nil OR SELF.isAdsNumber.intValue == 0)))',
    ])
    video_pred = " AND ".join([
        drop_cls(["XYAdsBase.VFAdViewModel", "_TtC9XYAdsBase13VFAdViewModel"]),
        f'(NOT ({is_cls("XYVFVideoContentViewModel")}) OR (SELF.isAdvertisement == NO AND SELF.isListAds == NO))',
        f'(NOT ({is_cls("XYVFVideoContentModel")}) OR (SELF.advertisement == nil AND (SELF.isAdsNumber == nil OR SELF.isAdsNumber.intValue == 0)))',
    ])
    search_pred = " AND ".join([
        drop_cls(search_pure),
        f'(NOT ({is_cls("XYPHSRNoteContainerModel")}) OR (SELF.ads == nil AND SELF.modelType != "ads" AND (SELF.note == nil OR SELF.note.isAdsNumber == nil OR SELF.note.isAdsNumber.intValue == 0)))',
        f'(NOT ({is_cls("XYPHSRNote")}) OR (SELF.isAdsNumber == nil OR SELF.isAdsNumber.intValue == 0))',
    ])
    return {
        "HOME_FEED_KEEP": home_pred,
        "VIDEO_FEED_KEEP": video_pred,
        "SEARCH_KEEP": search_pred,
    }


def validate_static_dir(out_dir: Path, source_tweaks: dict, errors: list):
    label = out_dir.name
    repo_path = out_dir / "repo.json"
    if not repo_path.is_file():
        errors.append(f"{label}/repo.json missing (run tools/make_source.py first)")
        return
    repo_bytes = repo_path.read_bytes()
    if len(repo_bytes) > 8 * 1024 * 1024:
        errors.append(f"{label}/repo.json exceeds jinsb 8MB kMaxIndex limit")
    repo = json.loads(repo_bytes.decode("utf-8"))
    pkgs = repo.get("packages", [])
    if len(pkgs) != len(source_tweaks):
        errors.append(f"{label}/repo.json has {len(pkgs)} package(s), expected {len(source_tweaks)}")
    seen_ids = set()
    for p in pkgs:
        pid = p.get("id")
        if pid not in source_tweaks:
            errors.append(f"{label}/repo.json unexpected package id {pid}")
            continue
        seen_ids.add(pid)
        pkg_file = out_dir / p["file"]
        if not pkg_file.is_file():
            errors.append(f"{label}: missing package file {p['file']}")
        else:
            data = pkg_file.read_bytes()
            if len(data) > 2 * 1024 * 1024:
                errors.append(f"{label}/{p['file']} exceeds jinsb 2MB kMaxPackage limit")
            actual_sha = hashlib.sha256(data).hexdigest()
            if actual_sha != p.get("sha256"):
                errors.append(f"{label}/{pid} SHA256 mismatch: repo={p.get('sha256')} actual={actual_sha}")
            body = json.loads(data.decode("utf-8"))
            if body.get("script") != source_tweaks[pid]["js"]:
                errors.append(f"{label}/{pid} script out of sync with source tweak.js")
        if p.get("icon") and not (out_dir / p["icon"]).is_file():
            errors.append(f"{label}: missing icon file {p['icon']}")
    missing = set(source_tweaks) - seen_ids
    if missing:
        errors.append(f"{label}/repo.json missing packages: {sorted(missing)}")
    if repo.get("icon") and not (out_dir / repo["icon"]).is_file():
        errors.append(f"{label}: missing source icon {repo['icon']}")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--metadata", help="Optional path to com.xingin.discover objc_metadata.json")
    args = ap.parse_args()

    errors = []

    src_json = json.loads((SRC_DIR / "source.json").read_text(encoding="utf-8"))
    assert src_json.get("name"), "source.json missing name"

    # Discover all source tweaks
    source_tweaks = {}
    for d in sorted(TWEAKS_DIR.iterdir()):
        if not d.is_dir() or not (d / "package.json").is_file():
            continue
        pkg = json.loads((d / "package.json").read_text(encoding="utf-8"))
        js = (d / "tweak.js").read_text(encoding="utf-8")
        source_tweaks[pkg["id"]] = {"dir": d.name, "pkg": pkg, "js": js}

    assert source_tweaks, "No tweaks found under source/tweaks/"

    # 1. Validate built static directories & inline JSON
    validate_static_dir(PUBLIC_DIR, source_tweaks, errors)
    if DOCS_DIR.is_dir():
        validate_static_dir(DOCS_DIR, source_tweaks, errors)
    if INLINE_FILE.is_file():
        ib = INLINE_FILE.read_bytes()
        if len(ib) > 8 * 1024 * 1024:
            errors.append("inline repo exceeds jinsb 8MB kMaxIndex limit")
        irepo = json.loads(ib.decode("utf-8"))
        ipkgs = {p["id"]: p for p in irepo.get("packages", [])}
        if set(ipkgs) != set(source_tweaks):
            errors.append(f"inline repo package ids mismatch: {sorted(ipkgs)} vs {sorted(source_tweaks)}")
        for pid, info in source_tweaks.items():
            if pid in ipkgs and ipkgs[pid].get("script") != info["js"]:
                errors.append(f"inline repo {pid} script out of sync with source tweak.js")

    # 2. Per-tweak static checks (JS syntax, prefs alignment, no duplicate targets, predicates)
    meta_checked = 0
    for pid, info in source_tweaks.items():
        name = info["dir"]
        pkg_json = info["pkg"]
        js_text = info["js"]

        check_js_delimiters(js_text, f"{name}/tweak.js", errors)

        always_entries, filter_entries, hook_entries, pref_keys = extract_tweak_hooks(js_text)
        declared_prefs = {r["key"] for r in pkg_json.get("prefs", []) if r.get("kind") != "note"}
        missing_prefs = pref_keys - declared_prefs
        if missing_prefs:
            errors.append(f"{name}: tweak.js reads undeclared prefs: {sorted(missing_prefs)}")

        seen_targets = {}
        for kind, cname, sel in (
            [("always", c, s) for c, s, _ in always_entries]
            + [("filter", c, s) for c, s, _, _ in filter_entries]
            + [("hook", c, s) for c, s in hook_entries]
        ):
            key = (cname, sel)
            if key in seen_targets:
                errors.append(f"{name}: duplicate target {cname} {sel} ({seen_targets[key]} and {kind})")
            seen_targets[key] = kind

        # Verify jinsb 2.0 Script.m bug avoidance: never use filter("+Class", ...)
        for cname, sel, _, _ in filter_entries:
            if cname.startswith("+"):
                errors.append(f"{name}: filter() cannot target class method {cname} {sel} in jinsb 2.0")

        if pid == "com.ephs.wbnoads":
            # Reconstruct WBS3_FEED_KEEP / WBS3_SUBITEM_KEEP / NAV_* identically to WBNoAds/tweak.js
            def wb_is_var(v, name):
                return f'CAST({v}, "NSString") BEGINSWITH "<{name}:"'
            def wb_cls(v, name):
                return f'({v} != nil AND {v}.class.description == "{name}")'
            def wb_status(expr):
                return (
                    f'{wb_cls(expr, "WBStatus")} AND ('
                    f'{expr}.isAd == YES OR {expr}.adState == 1 OR '
                    f'{expr}.statusTypeName CONTAINS "广告" OR '
                    f'{expr}.statusTypeName CONTAINS "廣告" OR '
                    f'{expr}.statusTypeName CONTAINS "推广" OR '
                    f'{expr}.statusTypeName CONTAINS "热推")'
                )
            def wb_vd(v):
                vd = f'{v}.viewData'
                vdg = f'({wb_cls(vd, "WBS3FeedCardData")} OR {wb_cls(vd, "WBS3PicCellCardData")} OR {wb_cls(vd, "WBS3SpanCardViewData")})'
                return f'{vdg} AND (({wb_status(vd + ".status")}) OR ({wb_status(vd + ".timelineItem")}))'
            def wb_cm(v):
                return f'{wb_cls(v, "WBS3CategoryCellModel")} AND (({wb_vd(v)}) OR ({v}.itemId != nil AND {v}.itemId BEGINSWITH "finder_window_CardType:118"))'
            cg = f'(NOT (SELF.class.description == "WBSCellCardGroup") OR SUBQUERY(SELF.cards, $c, ({wb_cls("$c", "WBS3FeedCard")} OR {wb_cls("$c", "WBS3PicCellCard")} OR {wb_cls("$c", "WBS3CellSpanCard")}) AND {wb_vd("$c")}).@count == 0)'
            dg = f'(NOT (SELF.class.description == "WBS3CategoryDummyGroupModel") OR SUBQUERY(SELF.subItems, $m, {wb_cm("$m")}).@count == 0)'
            sg = f'(NOT (SELF.class.description == "WBS3CategoryGroupModel") OR SUBQUERY(SELF.subItems, $m, {wb_cls("$m", "WBS3CategoryCellModel")} AND {wb_vd("$m")}).@count == 0)'
            dm = f'(NOT (SELF.class.description == "WBS3CategoryCellModel") OR NOT ({wb_cm("SELF")})) AND (NOT (SELF.class.description == "WBStatus") OR NOT ({wb_status("SELF")}))'
            wb_pred = " AND ".join([cg, dg, sg, dm])
            check_balanced(wb_pred, f"{name}/WBS3_FEED_KEEP", errors)
            if '.class.description ==' not in wb_pred:
                errors.append(f"{name}/WBS3_FEED_KEEP: missing class.description guard")
            nav_left = (
                f'(NOT ({wb_is_var("SELF", "UIBarButtonItem")}) OR ('
                f'(SELF.accessibilityLabel == nil OR SELF.accessibilityLabel != "超话") AND '
                f'(SELF.customView == nil OR NOT ({wb_is_var("SELF.customView", "WBSuperTopic")}))))'
            )
            nav_right = (
                f'(NOT ({wb_is_var("SELF", "UIBarButtonItem")}) OR ('
                f'(SELF.accessibilityLabel == nil OR (NOT (SELF.accessibilityLabel CONTAINS "红包") AND NOT (SELF.accessibilityLabel CONTAINS "抽奖"))) AND '
                f'(SELF.customView == nil OR (NOT ({wb_is_var("SELF.customView", "WBNavLotteryButton")}) AND '
                f'NOT ({wb_is_var("SELF.customView", "WBReadRedPacketView")}) AND '
                f'NOT ({wb_is_var("SELF.customView", "WBVideoLuckyMoneyButton")})))))'
            )
            check_balanced(nav_left, f"{name}/NAV_LEFT_KEEP", errors)
            check_balanced(nav_right, f"{name}/NAV_RIGHT_KEEP", errors)

        if pid == "com.ephs.xhsnoads":
            preds = eval_xhs_predicate_constants(js_text)
            for pname, pred in preds.items():
                check_balanced(pred, f"{name}/{pname}", errors)
                if 'CAST(SELF, "NSString") BEGINSWITH' not in pred:
                    errors.append(f"{name}/{pname}: missing CAST(SELF, \"NSString\") class guard")

            if args.metadata:
                meta = json.loads(Path(args.metadata).read_text(encoding="utf-8"))
                by_name = {c["name"]: c for c in meta["classes"]}
                by_addr = {c["address"]: c for c in meta["classes"]}

                def find_method(class_spec, sel):
                    is_meta = class_spec.startswith("+")
                    cname = class_spec[1:] if class_spec[:1] in "+-" else class_spec
                    c = by_name.get(cname)
                    if not c:
                        return None, f"class {cname} not found in metadata"
                    seen = set()
                    cur = c
                    while cur and cur["name"] not in seen:
                        seen.add(cur["name"])
                        mlist = cur["class_methods"] if is_meta else cur["methods"]
                        for m in mlist:
                            if m["selector"] == sel:
                                return m["encoding"], None
                        cur = by_addr.get(cur.get("super_address"))
                    return None, f"selector {sel} not found on {class_spec}"

                for cname, sel, val_str in always_entries:
                    enc, err = find_method(cname, sel)
                    if err:
                        errors.append(f"{name} always: {err}")
                        continue
                    tokens = parse_objc_type_tokens(enc)
                    ret = tokens[0].lstrip("rnNoORV") if tokens else ""
                    allowed = ALWAYS_ONE_RETS if val_str == "1" else ALWAYS_ZERO_RETS
                    if not ret or ret[0] not in allowed:
                        errors.append(
                            f"{name} always({cname}, {sel}, {val_str}): return type '{enc}' incompatible"
                        )
                    meta_checked += 1

                for cname, sel, arg_idx_str, _ in filter_entries:
                    enc, err = find_method(cname, sel)
                    if err:
                        errors.append(f"{name} filter: {err}")
                        continue
                    tokens = parse_objc_type_tokens(enc)
                    idx = int(arg_idx_str)
                    if 3 + idx >= len(tokens):
                        errors.append(f"{name} filter({cname}, {sel}, {idx}): arg out of range for '{enc}'")
                        continue
                    arg_tok = tokens[3 + idx].lstrip("rnNoORV")
                    if arg_tok != "@":
                        errors.append(f"{name} filter({cname}, {sel}, {idx}): arg '{arg_tok}' != '@'")
                    if sel.startswith("set") and sel.endswith(":") and sel.count(":") == 1:
                        prop = sel[3].lower() + sel[4:-1]
                        for iv in by_name[cname].get("ivars", []):
                            if iv.get("name", "").lstrip("_") == prop and "NSMutableArray" in iv.get("type", ""):
                                errors.append(f"{name} filter({cname}, {sel}): target ivar is NSMutableArray!")
                    meta_checked += 1

                for cname, sel in hook_entries:
                    enc, err = find_method(cname, sel)
                    if err:
                        errors.append(f"{name} hook: {err}")
                    else:
                        meta_checked += 1

        print(
            f"[{name}] id={pid} app={pkg_json.get('app')} ver={pkg_json.get('version')}: "
            f"always={len(always_entries)}, filter={len(filter_entries)}, "
            f"hook={len(hook_entries)}, prefs={len(declared_prefs)}"
        )

    print(f"Total packages={len(source_tweaks)}, XHS metadata checked={meta_checked}")
    if errors:
        print("FAILED:")
        for e in errors:
            print("  -", e)
        sys.exit(1)
    print("ALL CHECKS PASSED.")


if __name__ == "__main__":
    main()
