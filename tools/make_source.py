#!/usr/bin/env python3
# Compatible with 34306/jinsb tools/make_source.py format.
# Usage:
#   python tools/make_source.py source -o public
#   python tools/make_source.py source --inline inline_source.json
import argparse
import base64
import hashlib
import json
import os
import re
import shutil
import sys


def die(msg):
    sys.exit("make_source: " + msg)


def load(path):
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except Exception as e:
        die(f"{path}: {e}")


def main():
    ap = argparse.ArgumentParser(description="Build a jinsb 2.0 tweak source.")
    ap.add_argument("folder", help="Input source directory containing source.json and tweaks/")
    ap.add_argument("-o", "--out", help="Output static directory (creates repo.json, packages/, icons/)")
    ap.add_argument("--inline", help="Output single inline JSON file")
    a = ap.parse_args()

    if bool(a.out) == bool(a.inline):
        die("give -o <folder> or --inline <file>")

    src = load(os.path.join(a.folder, "source.json"))
    if not isinstance(src.get("name"), str) or not src["name"]:
        die('source.json needs "name"')

    kinds = {"switch", "slider", "text", "choice", "note"}
    packages = []
    tweaks_dir = os.path.join(a.folder, "tweaks")
    for name in sorted(os.listdir(tweaks_dir)) if os.path.isdir(tweaks_dir) else []:
        d = os.path.join(tweaks_dir, name)
        pkg_path = os.path.join(d, "package.json")
        if not os.path.isfile(pkg_path):
            continue
        p = load(pkg_path)
        for k in ("id", "name", "version"):
            if not isinstance(p.get(k), str) or not p[k]:
                die(f'{name}/package.json needs "{k}" (text)')
        if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,99}", p["id"]):
            die(f'{name}: "id" may hold letters, digits, ".", "-", "_"')
        if any(q["id"] == p["id"] for q, _, _ in packages):
            die(f'{name}: the id {p["id"]} is used twice')
        if p.get("only") not in (None, "duo", "bar"):
            die(f'{name}: "only" is "duo" or "bar"')
        if "app" in p and not (isinstance(p["app"], str) and re.fullmatch(r"[A-Za-z0-9.-]+", p["app"])):
            die(f'{name}: "app" must be a valid bundle identifier')
        js_path = os.path.join(d, "tweak.js")
        if not os.path.isfile(js_path):
            die(f"{name}: no tweak.js")
        for r in p.get("prefs", []):
            if r.get("kind") not in kinds:
                die(f'{name}: a setting needs "kind": one of {sorted(kinds)}')
            if r["kind"] != "note" and not r.get("key"):
                die(f'{name}: a setting needs "key"')
        icon_path = os.path.join(d, "icon.png")
        with open(js_path, encoding="utf-8") as f:
            js = f.read()
        packages.append((p, js, icon_path if os.path.isfile(icon_path) else None))

    if not packages:
        die("no tweak found in " + tweaks_dir)

    src_icon = os.path.join(a.folder, src.get("icon", "icon.png"))
    b64 = lambda path: base64.b64encode(open(path, "rb").read()).decode("ascii")
    index_fields = ("id", "name", "version", "author", "description", "section", "only", "app")

    if a.inline:
        repo = {"name": src["name"], "description": src.get("description", ""), "packages": []}
        if os.path.isfile(src_icon):
            repo["iconData"] = b64(src_icon)
        for p, js, icon in packages:
            entry = {k: p[k] for k in index_fields if k in p}
            entry["prefs"] = p.get("prefs", [])
            entry["script"] = js
            if icon:
                entry["iconData"] = b64(icon)
            repo["packages"].append(entry)
        with open(a.inline, "w", encoding="utf-8") as f:
            json.dump(repo, f, ensure_ascii=False, indent=1)
        print(f"{a.inline}: {len(packages)} tweak(s)")
    else:
        os.makedirs(os.path.join(a.out, "packages"), exist_ok=True)
        os.makedirs(os.path.join(a.out, "icons"), exist_ok=True)
        repo = {"name": src["name"], "description": src.get("description", ""), "packages": []}
        if os.path.isfile(src_icon):
            shutil.copyfile(src_icon, os.path.join(a.out, "icon.png"))
            repo["icon"] = "icon.png"
        for p, js, icon in packages:
            body = {k: p[k] for k in index_fields if k in p}
            body["prefs"] = p.get("prefs", [])
            body["script"] = js
            data = json.dumps(body, ensure_ascii=False, indent=1).encode("utf-8")
            rel = f'packages/{p["id"]}-{p["version"]}.json'
            with open(os.path.join(a.out, rel), "wb") as f:
                f.write(data)
            entry = {k: p[k] for k in index_fields if k in p}
            entry["file"] = rel
            entry["sha256"] = hashlib.sha256(data).hexdigest()
            if icon:
                shutil.copyfile(icon, os.path.join(a.out, "icons", p["id"] + ".png"))
                entry["icon"] = f'icons/{p["id"]}.png'
            repo["packages"].append(entry)
        with open(os.path.join(a.out, "repo.json"), "w", encoding="utf-8") as f:
            json.dump(repo, f, ensure_ascii=False, indent=1)
        print(f"{a.out}/repo.json: {len(packages)} tweak(s).")


if __name__ == "__main__":
    main()
