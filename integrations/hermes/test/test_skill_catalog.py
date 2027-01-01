from pathlib import Path
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from skill_catalog import catalog


class Catalog(unittest.TestCase):
    def test_classifies_sources_without_writing_or_dropping_duplicates(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        active, bundled, optional = [root / d for d in ("installed", "current", "options")]
        for folder, names in [(active, ["a", "b", "c", "d", "team/d"]), (bundled, ["a"]), (optional, ["b"])]:
            for name in names:
                (folder / name).mkdir(parents=True)
                (folder / name / "SKILL.md").write_text("example")
        (active / ".bundled_manifest").write_text("a:old\nc:old\n")
        (active / "a" / "changed.md").write_text("changed")
        data = catalog(active, bundled, optional)
        self.assertEqual([r["source"] for r in data], ["bundled", "optional", "former", "local", "local"])
        self.assertTrue(data[0]["modified"])
        self.assertFalse(data[1]["modified"])
        self.assertTrue(all(r["duplicate"] for r in data[-2:]))
        self.assertEqual(catalog(active, bundled, optional), data)
