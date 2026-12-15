from pathlib import Path
import json
from hashlib import sha256
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]


class ExportTest(unittest.TestCase):
    def test_release_report_checks_host_contents_and_reports_unavailable_projects(self):
        with tempfile.TemporaryDirectory() as directory:
            target = Path(directory) / "dsp408-console-electron" / "console"
            subprocess.run([sys.executable, str(ROOT / "tools/export_console.py"), target], check=True, capture_output=True)
            command = [sys.executable, str(ROOT / "tools/release_status.py"), directory]
            result = subprocess.run(command, capture_output=True, text=True)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("DSP408-Raider", result.stdout)
            self.assertIn("UI verified", result.stdout)
            (target / "style.css").write_text("stale")
            result = subprocess.run(command, capture_output=True, text=True)
            self.assertIn("style.css", result.stdout)
            self.assertNotIn("UI verified", result.stdout)

    def test_source_directory_cannot_be_used_as_a_destination(self):
        with tempfile.TemporaryDirectory() as directory:
            alias = Path(directory) / "ui-source"
            alias.symlink_to(ROOT / "web", target_is_directory=True)
            result = subprocess.run([sys.executable, str(ROOT / "tools/export_console.py"), str(alias), "--check"],
                                    capture_output=True, text=True)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("UI source", result.stderr)

    def test_refresh_preserves_local_edits_before_removing_obsolete_files(self):
        with tempfile.TemporaryDirectory() as directory:
            target = Path(directory)
            command = [sys.executable, str(ROOT / "tools/export_console.py"), directory]
            subprocess.run(command, check=True, capture_output=True)
            marker = target / "console-ui.json"
            manifest = json.loads(marker.read_text())
            old = target / "old-console.js"
            old.write_bytes(b"previous export")
            manifest["sha256"][old.name] = sha256(old.read_bytes()).hexdigest()
            marker.write_text(json.dumps(manifest))
            changed = target / "style.css"
            changed.write_text("/* hand edited in host */")
            before = marker.read_bytes()
            result = subprocess.run(command, capture_output=True, text=True)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("style.css", result.stderr)
            self.assertEqual(changed.read_text(), "/* hand edited in host */")
            self.assertEqual(marker.read_bytes(), before)
            self.assertTrue(old.is_file())

    def test_unmanaged_collision_and_linked_asset_are_preserved(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            target = root / "host"
            target.mkdir()
            asset = target / "style.css"
            asset.write_text("existing host file")
            command = [sys.executable, str(ROOT / "tools/export_console.py"), str(target)]
            self.assertNotEqual(subprocess.run(command, capture_output=True).returncode, 0)
            self.assertEqual(list(target.iterdir()), [asset])
            external = root / "source.css"
            asset.rename(external)
            asset.symlink_to(external)
            self.assertNotEqual(subprocess.run(command, capture_output=True).returncode, 0)
            self.assertEqual(external.read_text(), "existing host file")
            self.assertEqual(list(target.iterdir()), [asset])

    def test_snapshot_is_offline_and_preserves_the_host_adapter(self):
        with tempfile.TemporaryDirectory() as directory:
            target = Path(directory)
            adapter = target / "console-adapter.js"
            adapter.write_text("export const host = 'test';")
            command = [sys.executable, str(ROOT / "tools/export_console.py"), directory]
            subprocess.run(command, check=True)
            manifest = json.loads((target / "console-ui.json").read_text())
            self.assertEqual(len(manifest["revision"]), 40)
            self.assertIn("settings-eq-editor.js", manifest["sha256"])
            self.assertNotIn(adapter.name, manifest["sha256"])
            self.assertEqual(adapter.read_text(), "export const host = 'test';")
            subprocess.run(command + ["--check"], check=True)
            (target / "settings-eq-editor.js").write_text("out of sync")
            self.assertNotEqual(subprocess.run(command + ["--check"], capture_output=True).returncode, 0)


if __name__ == "__main__":
    unittest.main()
