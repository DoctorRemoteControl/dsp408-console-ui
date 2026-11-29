"""Bundle the tracked web assets at one commit in an independent DSP application."""

import argparse
from hashlib import sha256
from io import BytesIO
import json
from pathlib import Path
import re
import subprocess
import tarfile

ROOT = Path(__file__).resolve().parents[1]
MANIFEST = "console-ui.json"


def export(destination, ref, check):
    destination = destination.resolve()
    if destination.is_relative_to(ROOT) or ROOT.is_relative_to(destination):
        raise ValueError("Choose the web directory of a host application. This repository is the UI source.")
    revision = subprocess.check_output(
        ["git", "-C", ROOT, "rev-parse", "--verify", "--end-of-options", ref + "^{commit}"], text=True
    ).strip()
    archive = subprocess.check_output(["git", "-C", ROOT, "archive", revision, "web"])
    with tarfile.open(fileobj=BytesIO(archive)) as tar:
        files = {item.name.removeprefix("web/"): tar.extractfile(item).read()
                 for item in tar if item.isfile()}

    digests = {name: sha256(content).hexdigest() for name, content in sorted(files.items())}
    manifest_file = destination / MANIFEST
    if manifest_file.is_symlink():
        raise ValueError("Expected a regular file: " + str(manifest_file))
    previous = {}
    if manifest_file.exists():
        manifest = json.loads(manifest_file.read_bytes())
        if not isinstance(manifest, dict) or not isinstance(manifest.get("sha256"), dict):
            raise ValueError("Invalid console-ui.json")
        previous = manifest["sha256"]
        if not re.fullmatch(r"[0-9a-f]{40}", str(manifest.get("revision", ""))):
            raise ValueError("Invalid source revision in console-ui.json")

    # Check the whole destination before changing any file, including retired assets.
    files[MANIFEST] = (json.dumps({"revision": revision, "sha256": digests}, indent=2) + "\n").encode()
    updates = {}
    for name, data in files.items():
        path = destination / name
        if path.is_symlink() or (path.exists() and not path.is_file()):
            raise ValueError("Expected a regular file: " + str(path))
        current = path.read_bytes() if path.exists() else None
        if current == data:
            continue
        if check:
            raise ValueError("Missing or different console asset: " + name)
        if current is not None and name != MANIFEST and sha256(current).hexdigest() != previous.get(name):
            raise ValueError(f"Local changes in {path}. Preserve them in the UI source before exporting.")
        updates[path] = data

    retired = []
    for name in previous.keys() - digests.keys():
        if not re.fullmatch(r"[a-z0-9][a-z0-9.-]*", name) or name in {MANIFEST, "console-adapter.js"}:
            raise ValueError("Invalid managed filename: " + name)
        path = destination / name
        if path.is_symlink():
            raise ValueError("Expected a regular file: " + str(path))
        if not path.exists():
            continue
        if check or not path.is_file() or sha256(path.read_bytes()).hexdigest() != previous[name]:
            raise ValueError("Obsolete or modified managed asset: " + name)
        original = subprocess.check_output(["git", "-C", ROOT, "show", f"{manifest['revision']}:web/{name}"])
        if sha256(original).hexdigest() != previous[name]:
            raise ValueError("Cannot verify ownership of retired asset: " + name)
        retired.append(path)

    for path in retired:
        path.unlink()
    for path, data in updates.items():
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)
    print(f"{revision}  {len(digests)} shared assets  {destination}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("destination", type=Path)
    parser.add_argument("--ref", default="HEAD")
    parser.add_argument("--check", action="store_true")
    args = parser.parse_args()
    try:
        export(args.destination, args.ref, args.check)
    except (ValueError, OSError, subprocess.CalledProcessError) as exc:
        parser.exit(1, f"{exc}\n")
