#!/usr/bin/env python3
"""Package Chrome (.zip) and Firefox (.zip / .xpi) builds into dist/."""

import os
import zipfile

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DIST = os.path.join(ROOT, "dist")
INCLUDE_DIRS = ("src", "icons")


def add_common_files(zf: zipfile.ZipFile) -> None:
    for folder in INCLUDE_DIRS:
        base = os.path.join(ROOT, folder)
        for dirpath, _, filenames in os.walk(base):
            for name in sorted(filenames):
                if name.startswith("."):
                    continue
                full = os.path.join(dirpath, name)
                rel = os.path.relpath(full, ROOT)
                zf.write(full, rel)


def build_package(manifest_name: str, out_path: str) -> None:
    manifest_src = os.path.join(ROOT, manifest_name)
    with zipfile.ZipFile(out_path, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.write(manifest_src, "manifest.json")
        add_common_files(zf)
    print(f"Built {os.path.relpath(out_path, ROOT)} ({os.path.getsize(out_path)} bytes)")


def main() -> None:
    os.makedirs(DIST, exist_ok=True)
    build_package("manifest.json", os.path.join(DIST, "d2l-archiver-chrome.zip"))
    build_package("manifest.firefox.json", os.path.join(DIST, "d2l-archiver-firefox.zip"))


if __name__ == "__main__":
    main()
