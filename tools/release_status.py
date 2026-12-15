"""Report local revisions, upstream tracking and the four offline UI bundles."""
import argparse
import contextlib
import io
import json
from pathlib import Path
import subprocess

from export_console import ROOT, MANIFEST, export


BUNDLES = {
    "DSP408-on-OpenWrt": "web",
    "dsp408-console-tkinter": "dsp408_controller/web",
    "dsp408-console-electron": "console",
    "Open-DSP408-Controller": "dsp408-parent/dsp408-http/src/main/resources/web/console",
}


def git(directory, *args):
    return subprocess.check_output(["git", "-C", directory, *args], text=True, stderr=subprocess.DEVNULL).strip()


def report(workspace):
    projects = {"dsp408-console-ui": ROOT}
    projects.update({name: workspace / name for name in (*BUNDLES, "DSP408-Raider", "dsp408-protocol", "dsp408-proxy")})
    failed = False
    for name, repo in projects.items():
        fields = []
        if (repo / ".git").exists():
            try:
                fields.append(git(repo, "rev-parse", "--short=12", "HEAD"))
                if git(repo, "status", "--porcelain"):
                    fields.append("uncommitted")
                    failed = True
                ahead, behind = git(repo, "rev-list", "--left-right", "--count", "HEAD...@{upstream}").split()
                fields.append(f"ahead {ahead} behind {behind}")
                if behind != "0":
                    failed = True
            except subprocess.CalledProcessError:
                fields.append("no tracking information")
                failed = True
        else:
            fields.append("missing checkout")
            failed = True
        if name in BUNDLES:
            directory = repo / BUNDLES[name]
            try:
                manifest = json.loads((directory / MANIFEST).read_text())
                fields.append("UI " + str(manifest["revision"])[:12])
                with contextlib.redirect_stdout(io.StringIO()):
                    export(directory, "HEAD", True)
                fields.append("UI verified")
            except (OSError, ValueError, TypeError, KeyError, subprocess.CalledProcessError) as error:
                failed = True
                fields.append(str(error))
        print(f"{name:<24} " + "  ".join(fields))
    return int(failed)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("workspace", type=Path, nargs="?", default=ROOT.parent)
    raise SystemExit(report(parser.parse_args().workspace))
