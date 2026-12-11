import os
from pathlib import Path
import sys
import tempfile
import unittest
import uuid
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from apt_patch_observation import observation, read_packages, run
from host_jobs import patch_hosts
from host_jobs.handlers import metrics, prepare
from host_jobs.store import JobError, save


class AptObservationTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        for directory in ("var/lib/dpkg", "var/log", "var/lib/apt/periodic", "run"):
            (self.root / directory).mkdir(parents=True)
        self.status = self.root / "var/lib/dpkg/status"
        self.status.write_text("")
        self.log = self.root / "var/log/dpkg.log"

    def cache(self):
        return {"example:amd64": "2"}, ["pending"], ["held"]

    def test_partial_and_completed_upgrades_have_independent_evidence(self):
        self.log.write_text("2026-01-01 12:00:01 upgrade example:amd64 1 2\n"
                            "2026-01-01 12:00:02 status installed example:amd64 2\n"
                            "2026-01-01 12:00:03 upgrade pending:amd64 1 2\n"
                            "2026-01-01 12:00:04 status installed stale:amd64 9\n")
        marker = self.root / "var/lib/apt/periodic/update-success-stamp"
        marker.touch()
        os.utime(marker, (1234567890, 1234567890))
        (self.root / "run/reboot-required").touch()
        evidence = observation(self.root, self.cache)
        self.assertEqual(set(evidence["installedUpgrades"]), {"example:amd64"})
        self.assertEqual(evidence["indexUpdatedAtSeconds"], 1234567890)
        self.assertTrue(evidence["rebootMarker"])
        self.assertEqual(evidence["held"], ["held"])

    def test_architecture_independent_packages_match_native_dpkg_names(self):
        package = SimpleNamespace(name="example", installed=SimpleNamespace(architecture="all", version="2"),
                                  is_upgradable=False, _pkg=SimpleNamespace(selected_state=5))
        with patch.dict(sys.modules, apt=SimpleNamespace(Cache=lambda memonly: [package]),
                        apt_pkg=SimpleNamespace(SELSTATE_HOLD=5)):
            self.assertEqual(read_packages(), ({"example:all": "2"}, [], ["example:all"]))

    def test_missing_sources_and_changed_package_database(self):
        evidence = observation(self.root, self.cache)
        self.assertNotIn("installedUpgrades", evidence)
        self.assertNotIn("indexUpdatedAtSeconds", evidence)
        self.assertFalse(evidence["rebootMarker"])
        def changing_cache():
            self.status.write_text("changed")
            return self.cache()
        with self.assertRaises(RuntimeError):
            observation(self.root, changing_cache)

    def test_index_marker_changed_during_read(self):
        def refreshed_cache():
            (self.root / "var/lib/apt/periodic/update-success-stamp").touch()
            return self.cache()
        with self.assertRaises(RuntimeError):
            observation(self.root, refreshed_cache)

    def test_named_handler_reads_the_bound_receipt_without_package_names(self):
        request = str(uuid.uuid4())
        job = {"kind": "apt-patch-observation", "options": {"stateRoot": self.temp.name, "python": "/usr/bin/python3"}}
        command, _, _, receipt = prepare(job, request)
        self.assertIn("apt_patch_observation.py", command[1])
        data = observation(self.root, self.cache)
        with patch("apt_patch_observation.observation", return_value=data) as read:
            run(receipt, request)
            run(receipt, request)
            read.assert_called_once()
        projected = metrics(job, receipt, "")
        self.assertEqual(projected, {"pendingPackages": 1, "heldPackages": 1, "rebootMarker": False})
        save(receipt, {"contract":"agentx.apt-observation/v1","requestId":str(uuid.uuid4())})
        with self.assertRaises(JobError):
            metrics(job, receipt, "")

    def test_scope_includes_unobserved_posix_hosts_and_fences_reassigned_jobs(self):
        host = {"platform": "posix", "label": "Example"}
        rows = patch_hosts.configured_hosts({"hosts":{"a":host, "b":host, "w":{"platform":"windows","label":"Win"}}})
        job = {"id":"observe","hostId":"a","kind":"apt-patch-observation"}
        record = {"jobId":"observe","job":job, "host":host, "createdAt":"2026-01-01","metrics":{}}
        patch_hosts.add_receipt(rows, host, job, record)
        patch_hosts.add_receipt(rows, host, {**job, "hostId":"b"}, record)
        self.assertIn("observation", rows["a"])
        self.assertNotIn("observation", rows["b"])
        self.assertNotIn("w", rows)
