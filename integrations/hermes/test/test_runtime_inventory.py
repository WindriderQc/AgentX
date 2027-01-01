import importlib.util
from pathlib import Path
import tempfile
import unittest

spec = importlib.util.spec_from_file_location("inventory", Path(__file__).resolve().parents[1] / "runtime_inventory.py")
inventory = importlib.util.module_from_spec(spec)
spec.loader.exec_module(inventory)


class Inventory(unittest.TestCase):
    def test_changed_content_target_and_removed_entry_are_visible(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            for directory in ("v1", "v2"):
                (root / directory).mkdir()
                (root / directory / "plugin.py").write_text("private data placeholder")
            link = root / "current"
            link.symlink_to(root / "v1")
            manifest = {"plugin": {"kind": "tree", "path": str(link)}}
            before = inventory.snapshot(manifest)
            self.assertNotIn("private data", str(before))
            self.assertEqual(inventory.changed(before, inventory.snapshot(manifest)), [])
            link.unlink()
            link.symlink_to(root / "v2")
            second = inventory.snapshot(manifest)
            self.assertEqual(inventory.changed(before, second), ["plugin"])
            (link / "plugin.py").write_text("changed")
            self.assertEqual(inventory.changed(second, inventory.snapshot(manifest)), ["plugin"])
            self.assertEqual(inventory.changed(second, {}), ["plugin"])
            (link / "outside.py").symlink_to(root / "v1" / "plugin.py")
            with self.assertRaises(ValueError):
                inventory.snapshot(manifest)

    def test_packages_and_missing_inputs(self):
        with tempfile.TemporaryDirectory() as tmp:
            spec = {"frozen": {"kind": "packages", "path": tmp}}
            with self.assertRaises(ValueError):
                inventory.snapshot(spec)
            p = Path(tmp) / "lib/python3.14/site-packages/pkg-1.2.dist-info/METADATA"
            p.parent.mkdir(parents=True)
            p.touch()
            self.assertEqual(inventory.snapshot(spec)["frozen"]["distributions"], ["pkg-1.2.dist-info"])
