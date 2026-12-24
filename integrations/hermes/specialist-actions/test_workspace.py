from concurrent.futures import ThreadPoolExecutor
from hashlib import sha256
import importlib.util
import json
import os
from pathlib import Path
import stat
import tempfile
import unittest
from unittest.mock import patch


spec = importlib.util.spec_from_file_location("specialist_workspace", Path(__file__).with_name("workspace.py"))
workspace = importlib.util.module_from_spec(spec)
spec.loader.exec_module(workspace)


class Registry:
    def __init__(self, root):
        self.entries = {}
        workspace.register_workspace(self, root)

    def register_tool(self, *, name, handler, schema, toolset):
        self.entries[name] = (handler, schema, toolset)

    def call(self, operation, args):
        handler = self.entries["workspace_" + operation][0]
        return json.loads(handler(args, session_id="fixture"))


class WorkspaceTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.base = Path(directory.name).resolve()
        self.root = self.base / "notes"
        self.root.mkdir(mode=0o700)
        self.tools = Registry(self.root)
        self.call = self.tools.call

    def test_tools_are_scoped_and_args_are_closed_even_without_schema_validation(self):
        self.assertEqual(set(self.tools.entries), {"workspace_list", "workspace_read", "workspace_write"})
        for name, (_, schema, toolset) in self.tools.entries.items():
            self.assertEqual(toolset, "specialist-actions")
            self.assertEqual(schema["name"], name)
            self.assertIs(schema["parameters"]["additionalProperties"], False)
        for operation, args in [("list", {"path": "."}), ("read", ["x.md"]), ("read", None),
                                ("write", {"name": "x.md", "content": "x", "force": True}),
                                ("write", {"name": "x.md"}), ("write", {"content": "x"}),
                                ("read", {"name": "x.md", "path": "other"})]:
            self.assertIn("error", self.call(operation, args))
        self.assertFalse(list(self.root.iterdir()))

    def test_utf8_create_read_and_replace(self):
        data = "Résultat\n".encode()
        proof = {"name": "test_01.md", "bytes": len(data), "sha256": sha256(data).hexdigest()}
        self.assertEqual(self.call("write", {"name": "test_01.md", "content": data.decode()}), proof)
        self.assertEqual(self.call("read", {"name": "test_01.md"}), {**proof, "content": data.decode()})
        self.assertEqual(stat.S_IMODE((self.root / "test_01.md").stat().st_mode), 0o600)
        update = {"name": "test_01.md", "content": "new", "sha256": proof["sha256"]}
        self.assertEqual(self.call("write", update)["sha256"], sha256(b"new").hexdigest())
        self.assertEqual((self.root / "test_01.md").read_bytes(), b"new")
        self.assertEqual(self.call("list", {}), {"files": [{"name": "test_01.md", "bytes": 3}]})
        another = self.base / "isolated"
        another.mkdir(mode=0o700)
        self.assertEqual(Registry(another).call("list", {}), {"files": []})
        self.assertIn("error", Registry(another).call("read", {"name": "test_01.md"}))

    def test_no_clobber_or_upsert_with_wrong_or_missing_hash(self):
        args = {"name": "notes.csv", "content": "day,hours\n"}
        self.assertIn("error", self.call("write", {**args, "sha256": "0" * 64}))
        self.assertFalse((self.root / "notes.csv").exists())
        self.call("write", args)
        for override in [{}, *({"sha256": value} for value in (None, "", "0" * 64, 123, "X" * 64, True))]:
            self.assertIn("error", self.call("write", {**args, "content": "changed", **override}))
        self.assertEqual((self.root / "notes.csv").read_bytes(), b"day,hours\n")

    def test_only_one_writer_can_replace_the_same_version(self):
        first = self.call("write", {"name": "note.txt", "content": "first"})
        handlers = [Registry(self.root), Registry(self.root)]

        def replace(index):
            return handlers[index].call("write", {"name": first["name"], "sha256": first["sha256"],
                                                   "content": str(index)})

        with ThreadPoolExecutor(max_workers=2) as executor:
            results = list(executor.map(replace, [0, 1]))
        successes = [index for index in (0, 1) if "sha256" in results[index]]
        self.assertEqual(len(successes), 1)
        self.assertEqual((self.root / "note.txt").read_text(), str(successes[0]))
        self.assertEqual(list(self.root.iterdir()), [self.root / "note.txt"])

    def test_unsafe_names_and_instruction_files_are_invisible(self):
        for name in ["AGENTS.md", "SoUl.md", "SKILL.md", "CONFIG.csv", "system-prompt.txt",
                     "instructions.md", "profile.txt", "tools.md", "foo.py", "file.md.txt", ".env"]:
            (self.root / name).write_text("ignored")
        for name in [p.name for p in self.root.iterdir()] + [
                "../outside.txt", str(self.base / "absolute.md"), ".hidden.txt", "--bad.md", "a/b.txt",
                "a\\b.txt", "x.md\n", "test.md\x00", "a*.txt", "a" * 65 + ".md", "", [], None]:
            self.assertIn("error", self.call("read", {"name": name}))
            self.assertIn("error", self.call("write", {"name": name, "content": "changed"}))
        self.assertEqual(self.call("list", {}), {"files": []})
        self.assertTrue(all(p.read_text() == "ignored" for p in self.root.iterdir()))
        self.assertEqual(list(self.base.iterdir()), [self.root])

    def test_no_symlinks_hardlinks_subdirectories_or_fifos(self):
        target = self.base / "outside.txt"
        target.write_bytes(b"fixture")
        (self.root / "symbolic.md").symlink_to(target)
        (self.root / "broken.md").symlink_to(self.base / "missing")
        os.link(target, self.root / "hardlink.csv")
        os.mkfifo(self.root / "fifo.txt")
        (self.root / "directory.txt").mkdir()
        for path in self.root.iterdir():
            self.assertIn("error", self.call("read", {"name": path.name}))
            for extra in [{}, {"sha256": sha256(b"fixture").hexdigest()}]:
                self.assertIn("error", self.call("write", {"name": path.name, "content": "changed", **extra}))
        self.assertEqual(self.call("list", {}), {"files": []})
        self.assertEqual(target.read_bytes(), b"fixture")
        self.assertFalse((self.base / "missing").exists())

    def test_reject_public_missing_and_symlinked_roots_including_ancestors(self):
        self.root.chmod(0o755)
        self.assertIn("error", self.call("list", {}))
        self.root.chmod(0o700)
        alias = self.base / "alias"
        alias.symlink_to(self.base, target_is_directory=True)
        linked = self.base / "linked"
        linked.symlink_to(self.root, target_is_directory=True)
        for root in (self.base / "missing", alias / "notes", linked, self.root / "..", Path("relative")):
            response = Registry(root).call("write", {"name": "note.txt", "content": "blocked"})
            self.assertIn("error", response)
            self.assertNotIn(str(self.base), str(response))
        self.assertFalse((self.base / "missing").exists())
        self.assertFalse(list(self.root.iterdir()))

    def test_maximum_is_in_bytes_and_binary_data_is_rejected(self):
        boundary = "é" * 8192
        for content in [boundary + "a", "x" * 16385, "", None, False, "\x00", "\ud800"]:
            self.assertIn("error", self.call("write", {"name": "limit.md", "content": content}))
        receipt = self.call("write", {"name": "limit.md", "content": boundary})
        self.assertEqual(receipt["bytes"], 16384)
        self.assertEqual(self.call("read", {"name": "limit.md"})["content"], boundary)
        for invalid in [b"x" * 16385, b"\xff", b"nul\x00"]:
            (self.root / "existing.txt").write_bytes(invalid)
            self.assertIn("error", self.call("read", {"name": "existing.txt"}))
            self.assertIn("error", self.call("write", {"name": "existing.txt", "content": "new",
                                                       "sha256": sha256(invalid).hexdigest()}))
            self.assertEqual((self.root / "existing.txt").read_bytes(), invalid)

    def test_write_failure_preserves_previous_version_and_cleans_staging(self):
        first = self.call("write", {"name": "note.md", "content": "original"})
        with patch.object(workspace.os, "fsync", side_effect=OSError("private failure")):
            result = self.call("write", {"name": first["name"], "content": "changed", "sha256": first["sha256"]})
            self.assertIn("error", result)
            self.assertNotIn("private failure", str(result))
            self.assertIn("error", self.call("write", {"name": "other.md", "content": "failed"}))
        self.assertEqual(list(self.root.iterdir()), [self.root / "note.md"])
        self.assertEqual((self.root / "note.md").read_bytes(), b"original")


if __name__ == "__main__":
    unittest.main()
