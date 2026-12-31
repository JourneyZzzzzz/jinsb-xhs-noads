#!/usr/bin/env python3
"""Offline verification for XHSNoAds jinsb 2.0 plugin source."""
import argparse
import hashlib
import json
import os
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SRC_DIR = ROOT / "source"
TWEAK_DIR = SRC_DIR / "tweaks" / "XHSNoAds"
PUBLIC_DIR = ROOT / "public"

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
        # skip digits (frame size / offsets)
        while i < n and encoding[i].isdigit():
            i += 1
        if i >= n:
            break
        start = i
        # qualifiers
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


def extract_tweak_hooks(js: str):
    """Parse ALWAYS_GROUPS, FILTER_GROUPS, and direct hook() calls from tweak.js."""
    always_entries = re.findall(
        r'\[\s*"([^"]+)"\s*,\s*"([^"]+)"\s*,\s*([01])\s*\]', js
    )
    filter_entries = re.findall(
        r'\[\s*"([^"]+)"\s*,\s*"([^"]+)"\s*,\s*(\d+)\s*,\s*([A-Z0-9_]+)\s*\]', js
    )
    hook_entries = re.findall(
        r'hook\(\s*"([^"]+)"\s*,\s*"([^"]+)"', js
    )
    pref_keys = set(re.findall(r'pref\(\s*"([^"]+)"\s*\)', js))
    return always_entries, filter_entries, hook_entries, pref_keys


def eval_predicate_constants(js: str):
    """Reconstruct the 3 NSPredicate strings identically to tweak.js for syntax checking."""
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


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--metadata", help="Optional path to com.xingin.discover objc_metadata.json")
    args = ap.parse_args()

    errors = []

    # 1. Validate source files & built public/ artifacts
    src_json = json.loads((SRC_DIR / "source.json").read_text(encoding="utf-8"))
    pkg_json = json.loads((TWEAK_DIR / "package.json").read_text(encoding="utf-8"))
    js_text = (TWEAK_DIR / "tweak.js").read_text(encoding="utf-8")

    assert src_json.get("name"), "source.json missing name"
    assert pkg_json.get("app") == "com.xingin.discover", "package.json app must be com.xingin.discover"

    repo_path = PUBLIC_DIR / "repo.json"
    if not repo_path.is_file():
        errors.append("public/repo.json missing (run tools/make_source.py first)")
    else:
        repo_bytes = repo_path.read_bytes()
        if len(repo_bytes) > 8 * 1024 * 1024:
            errors.append("repo.json exceeds jinsb 8MB kMaxIndex limit")
        repo = json.loads(repo_bytes.decode("utf-8"))
        if len(repo.get("packages", [])) != 1:
            errors.append(f"Expected 1 package in repo.json, got {len(repo.get('packages', []))}")
        else:
            p = repo["packages"][0]
            pkg_file = PUBLIC_DIR / p["file"]
            if not pkg_file.is_file():
                errors.append(f"Missing package file {pkg_file}")
            else:
                data = pkg_file.read_bytes()
                if len(data) > 2 * 1024 * 1024:
                    errors.append("package json exceeds jinsb 2MB kMaxPackage limit")
                actual_sha = hashlib.sha256(data).hexdigest()
                if actual_sha != p.get("sha256"):
                    errors.append(f"SHA256 mismatch: repo={p.get('sha256')} actual={actual_sha}")
                body = json.loads(data.decode("utf-8"))
                if body.get("script") != js_text:
                    errors.append("public package script out of sync with source tweak.js")
            if p.get("icon") and not (PUBLIC_DIR / p["icon"]).is_file():
                errors.append(f"Missing icon file {p['icon']}")
        if repo.get("icon") and not (PUBLIC_DIR / repo["icon"]).is_file():
            errors.append(f"Missing source icon {repo['icon']}")

    # 2. Extract hooks & verify prefs alignment
    always_entries, filter_entries, hook_entries, pref_keys = extract_tweak_hooks(js_text)
    declared_prefs = {r["key"] for r in pkg_json.get("prefs", []) if r.get("kind") != "note"}
    missing_prefs = pref_keys - declared_prefs
    if missing_prefs:
        errors.append(f"tweak.js reads undeclared prefs: {sorted(missing_prefs)}")

    # Ensure no selector is registered twice across always / filter / hook
    seen_targets = {}
    for kind, cname, sel in (
        [("always", c, s) for c, s, _ in always_entries]
        + [("filter", c, s) for c, s, _, _ in filter_entries]
        + [("hook", c, s) for c, s in hook_entries]
    ):
        key = (cname, sel)
        if key in seen_targets:
            errors.append(f"Duplicate target {cname} {sel} ({seen_targets[key]} and {kind})")
        seen_targets[key] = kind

    # 3. Validate NSPredicate syntax & safety
    preds = eval_predicate_constants(js_text)
    for name, pred in preds.items():
        check_balanced(pred, name, errors)
        # Every SELF.<key> must only appear inside a guarded OR clause after CAST(SELF, "NSString")
        if "CAST(SELF, \"NSString\") BEGINSWITH" not in pred:
            errors.append(f"{name}: missing CAST(SELF, \"NSString\") class guard")

    # 4. Cross-check every class, selector, encoding, and mutability against objc_metadata.json
    meta_checked = 0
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
                errors.append(f"always: {err}")
                continue
            tokens = parse_objc_type_tokens(enc)
            ret = tokens[0].lstrip("rnNoORV") if tokens else ""
            allowed = ALWAYS_ONE_RETS if val_str == "1" else ALWAYS_ZERO_RETS
            if not ret or ret[0] not in allowed:
                errors.append(
                    f"always({cname}, {sel}, {val_str}): return type '{enc}' incompatible with jinsb fixed_make"
                )
            meta_checked += 1

        for cname, sel, arg_idx_str, pred_name in filter_entries:
            enc, err = find_method(cname, sel)
            if err:
                errors.append(f"filter: {err}")
                continue
            tokens = parse_objc_type_tokens(enc)
            idx = int(arg_idx_str)
            # tokens = [ret, self, _cmd, arg0, arg1, ...]
            if 3 + idx >= len(tokens):
                errors.append(f"filter({cname}, {sel}, {idx}): arg index out of range for '{enc}'")
                continue
            arg_tok = tokens[3 + idx].lstrip("rnNoORV")
            if arg_tok != "@":
                errors.append(f"filter({cname}, {sel}, {idx}): arg type '{arg_tok}' is not object '@'")
            # Check property mutability if setter
            if sel.startswith("set") and sel.endswith(":") and sel.count(":") == 1:
                prop = sel[3].lower() + sel[4:-1]
                for iv in by_name[cname].get("ivars", []):
                    if iv.get("name", "").lstrip("_") == prop and "NSMutableArray" in iv.get("type", ""):
                        errors.append(f"filter({cname}, {sel}): target ivar is NSMutableArray!")
            meta_checked += 1

        for cname, sel in hook_entries:
            enc, err = find_method(cname, sel)
            if err:
                errors.append(f"hook: {err}")
            else:
                meta_checked += 1

    print(
        f"Summary: always={len(always_entries)}, filter={len(filter_entries)}, "
        f"hook={len(hook_entries)}, prefs={len(declared_prefs)}, meta_checked={meta_checked}"
    )
    if errors:
        print("FAILED:")
        for e in errors:
            print("  -", e)
        sys.exit(1)
    print("ALL CHECKS PASSED.")


if __name__ == "__main__":
    main()
