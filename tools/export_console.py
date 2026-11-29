"""Bundle the tracked web assets at one commit in an independent DSP application."""

import argparse
from hashlib import sha256
from io import BytesIO
import json
from pathlib import Path
import subprocess
import tarfile

ROOT = Path(__file__).resolve().parents[1]
MANIFEST = "console-ui.json"


def export(destination, ref, check):
    revision = subprocess.check_output(
        ["git", "-C", ROOT, "rev-parse", "--verify", "--end-of-options", ref + "^{commit}"], text=True
    ).strip()
    archive = subprocess.check_output(["git", "-C", ROOT, "archive", revision, "web"])
    with tarfile.open(fileobj=BytesIO(archive)) as tar:
        files = {item.name.removeprefix("web/"): tar.extractfile(item).read()
                 for item in tar if item.isfile()}

    digests = {name: sha256(content).hexdigest() for name, content in sorted(files.items())}
    files[MANIFEST] = (json.dumps({"revision": revision, "sha256": digests}, indent=2) + "\n").encode()
    manifest_file = destination / MANIFEST
    previous = json.loads(manifest_file.read_bytes())["sha256"] if manifest_file.is_file() else {}
    for name in previous.keys() - digests.keys():
        if Path(name).name != name or name == "console-adapter.js":
            raise ValueError("Invalid managed filename: " + name)
        old = destination / name
        if old.exists():
            if check or sha256(old.read_bytes()).hexdigest() != previous[name]:
                raise ValueError("Obsolete or modified managed asset: " + name)
            old.unlink()
    for name, data in files.items():
        path = destination / name
        if path.is_file() and path.read_bytes() == data:
            continue
        if check:
            raise ValueError("Missing or different console asset: " + name)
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
