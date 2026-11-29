from pathlib import Path
import json
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]


class ExportTest(unittest.TestCase):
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
