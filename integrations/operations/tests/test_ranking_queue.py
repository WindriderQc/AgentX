"""Local transport checks. No SSH connection, Core service or native dispatch."""
import json
from pathlib import Path
import shlex
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from ranking_queue import Queue, QueueError


CONFIG = {"ssh": "queue-host", "wrapper": "/opt/operator/queue", "actor": "operator-1", "bucket": "/opt/receipts"}
JOB = {"id": "12345678-1234-4567-8123-123456789abc", "revision": 9}


def response(data):
    return subprocess.CompletedProcess([], 0, json.dumps({"ok": True, "data": data}).encode())


class QueueTests(unittest.TestCase):
    def setUp(self):
        self.queue = Queue(CONFIG)

    @patch("ranking_queue.subprocess.run")
    def test_cli(self, run):
        run.return_value = response({"jobs": [JOB], "available": True})
        self.assertEqual(self.queue.jobs(), [JOB])
        self.assertEqual(shlex.split(run.call_args.args[0][-1]), [CONFIG["wrapper"], "list", "--actor", "operator-1"])
        run.return_value = response(JOB)
        for op in ("show", "reserve", "cancel", "begin-operator"):
            with self.subTest(op=op):
                start = "2000-01-01T00:00:00Z" if op == "reserve" else None
                self.assertEqual(self.queue.call(op, JOB, start=start), JOB)
                argv = run.call_args.args[0]
                self.assertEqual((argv[0], argv[-2]), ("ssh", CONFIG["ssh"]))
                self.assertIn("BatchMode=yes", argv)
                self.assertIn("StrictHostKeyChecking=yes", argv)
                expected = [CONFIG["wrapper"], op, "--actor", CONFIG["actor"], "--id", JOB["id"]]
                if op != "show":
                    expected += ["--revision", "9"]
                if start:
                    expected += ["--start", start]
                self.assertEqual(shlex.split(argv[-1]), expected)

    @patch("ranking_queue.subprocess.run")
    def test_files_pass_only_after_publication(self, run):
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp) / "sample.json"
            path.write_bytes(b'{"value": 2}\n')
            for op, job in (("submit", None), ("finish-operator", JOB)):
                run.reset_mock()
                run.return_value = response(JOB)
                self.assertEqual(self.queue.call(op, job, file=path), JOB)
                upload, call = run.call_args_list
                self.assertEqual(upload.kwargs["input"], path.read_bytes())
                cmd = shlex.split(call.args[0][-1])
                self.assertEqual(cmd[-2:], ["--file", "/opt/receipts/sample.json"])
                if op == "finish-operator":
                    self.assertEqual(cmd[4:-2], ["--id", JOB["id"], "--revision", "9"])
                self.assertEqual(call.kwargs["input"], b"")
            run.reset_mock()
            run.return_value = subprocess.CompletedProcess([], 1, b"")
            with self.assertRaisesRegex(QueueError, "immutable"):
                self.queue.call("submit", file=path)
            run.assert_called_once()

    def test_atomic_publication_in_disposable_directory(self):
        # Run just the quoted publication command locally in place of SSH.
        local = subprocess.run
        with tempfile.TemporaryDirectory() as temp, patch("ranking_queue.subprocess.run") as run:
            bucket = Path(temp) / "sealed ' $(false); records"
            queue = Queue(dict(CONFIG, bucket=str(bucket)))
            src = Path(temp) / "test.json"
            src.write_bytes(b"complete\n")
            dest = bucket / src.name

            def publish(argv, **kwargs):
                self.assertEqual(shlex.split(argv[-1])[:2], ["sh", "-c"])
                return local(["sh", "-c", argv[-1]], **kwargs)

            run.side_effect = lambda argv, **kwargs: publish(argv, **dict(kwargs, input=b"truncated"))
            with self.assertRaises(QueueError):
                queue._upload(src)
            self.assertFalse(dest.exists())
            run.side_effect = publish
            self.assertEqual(queue._upload(src), str(dest))
            inode = dest.stat().st_ino
            self.assertEqual(dest.stat().st_mode & 0o777, 0o600)
            self.assertEqual(queue._upload(src), str(dest))
            self.assertEqual(dest.stat().st_ino, inode)
            src.write_bytes(b"replacement")
            with self.assertRaises(QueueError):
                queue._upload(src)
            self.assertEqual(dest.read_bytes(), b"complete\n")
            self.assertEqual(list(bucket.iterdir()), [dest])
            dest.unlink()
            dest.symlink_to(src)
            with self.assertRaises(QueueError):
                queue._upload(src)

    @patch("ranking_queue.subprocess.run")
    def test_rejects_bad_input_before_transport(self, run):
        for key, value in (("ssh", "-oProxyCommand=bad"), ("ssh", "remote; echo"), ("actor", "bad\nactor"),
                           ("wrapper", "relative"), ("bucket", "/example/../out"), ("bucket", "/")):
            with self.assertRaises(ValueError):
                Queue(dict(CONFIG, **{key: value}))
        for name in ("../escape", "/elsewhere", "a/b", "file;id", "."):
            with self.assertRaises(ValueError):
                self.queue.receipt_ref(name)
        for op, job in (("run", JOB), ("submit", None), ("finish-operator", JOB), ("reserve", JOB),
                        ("cancel", dict(JOB, revision=True)), ("show", dict(JOB, id="bad; id"))):
            with self.assertRaises(ValueError):
                self.queue.call(op, job)
        run.assert_not_called()

    @patch("ranking_queue.subprocess.run")
    def test_never_replays_an_uncertain_call(self, run):
        for reply in (subprocess.CompletedProcess([], 255, b""),
                      subprocess.CompletedProcess([], 3, b'{"ok":false,"message":"overlap"}'),
                      subprocess.CompletedProcess([], 0, b"{"),
                      response({"id": "different"}),
                      subprocess.TimeoutExpired(["ssh"], 60)):
            run.reset_mock()
            run.side_effect = [reply]
            with self.assertRaisesRegex(QueueError, "Reconcile") as caught:
                self.queue.call("begin-operator", JOB)
            self.assertNotIn("overlap", str(caught.exception))
            run.assert_called_once()

    @patch("ranking_queue.subprocess.run")
    def test_refusal_and_missing_queue_are_visible(self, run):
        run.return_value = subprocess.CompletedProcess([], 1, b'{"ok":false,"message":"reservation overlap"}')
        with self.assertRaisesRegex(QueueError, "reservation overlap"):
            self.queue.call("reserve", JOB, start="2000-01-01T00:00:00Z")
        for data in ({"jobs": [], "available": False}, {}, {"jobs": [None]}):
            run.return_value = response(data)
            with self.assertRaises(QueueError):
                self.queue.jobs()


if __name__ == "__main__":
    unittest.main()
