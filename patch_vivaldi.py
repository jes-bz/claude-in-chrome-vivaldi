#!/usr/bin/env python3
"""Patch an unpacked copy of Claude in Chrome so it works in Vivaldi. See README.md.

Usage: python3 patch_vivaldi.py <unpacked-extension-dir>

Touches the extension in two places only:
  1. manifest.json: static side_panel.default_path, contextMenus permission.
  2. service-worker-loader.js: imports vivaldi-tabgroup-shim.js first.
Also moves _metadata/ out (Vivaldi won't load unpacked extensions containing it).
"""
import json
import pathlib
import shutil
import sys

root = pathlib.Path(sys.argv[1]).expanduser()
here = pathlib.Path(__file__).resolve().parent
changes = []

# 1. Manifest
mf = root / "manifest.json"
m = json.loads(mf.read_text())
if m.get("side_panel", {}).get("default_path") != "sidepanel.html":
    m["side_panel"] = {"default_path": "sidepanel.html"}
    changes.append("manifest: side_panel.default_path")
if "contextMenus" not in m.get("permissions", []):
    m.setdefault("permissions", []).append("contextMenus")
    changes.append("manifest: contextMenus permission")
mf.write_text(json.dumps(m, indent=3, ensure_ascii=False))

# 2. _metadata
md = root / "_metadata"
if md.exists():
    bak = root.with_name(root.name + "-metadata-backup")
    if bak.exists():
        shutil.rmtree(bak)
    shutil.move(md, bak)
    changes.append(f"moved _metadata -> {bak.name}")

# 3. Shim (always copied so shim updates apply; only the loader edit is reported)
shutil.copy(here / "vivaldi-tabgroup-shim.js", root / "vivaldi-tabgroup-shim.js")
loader = root / "service-worker-loader.js"
ls = loader.read_text()
if "vivaldi-tabgroup-shim.js" not in ls:
    loader.write_text("import './vivaldi-tabgroup-shim.js';\n" + ls)
    changes.append("service-worker-loader: import shim")

print("\n".join(changes) or "already patched")
