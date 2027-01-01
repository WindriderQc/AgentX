"""No native service, home or real decision is used in these tests."""
import json
from pathlib import Path
import sys
import tempfile
import unittest
import uuid

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from profile_changes.review import Store
from profile_changes.runtime import execute


class MockGateway:
    def __init__(self):
        self.stops = 0
        self.starts = [True]
        self.released = False
        self.free = True

    def wait(self, idle, timeout):
        return self.free

    def ready(self, idle):
        return self.free

    def invariants(self, target):
        return True

    def lease(self, key, lease_id=None):
        if lease_id:
            self.released = True
            return True
        return str(uuid.uuid4())

    def stop(self):
        self.stops += 1

    def start(self):
        return self.starts.pop(0)


class ProfileReview(unittest.TestCase):
    def setUp(self):
        tmp = self.enterContext(tempfile.TemporaryDirectory())
        self.home = Path(tmp) / 'profile'
        self.home.mkdir()
        self.live = self.home / 'SOUL.md'
        self.live.write_text('original')
        self.cfg = dict(home=str(self.home), profile='personal', store=str(Path(tmp)/'private'), reviewer='owner',
                        ttlSeconds=600, turnCeiling=32, ordinaryPlugins=[])
        self.clock = 10
        self.store = Store(self.cfg, lambda:self.clock)
        self.key = str(uuid.uuid4())
        self.proposal = dict(id=self.key, action='propose', target='SOUL.md', change='updated', reason='sample')
        self.gateway = MockGateway()

    def ask(self, **kwargs):
        return self.store.request({**self.proposal, **kwargs})[0]

    def decide(self, row, choice='approve', **kwargs):
        return self.store.decide(self.key, row['digest'], choice, reviewer='owner', receipt='private-owner-ref', **kwargs)

    def apply(self):
        return self.store.request(dict(action='apply', id=self.key))

    def status(self):
        return self.store.request(dict(action='status', id=self.key))[0]

    def test_unattended_and_forged_decisions_have_no_authority(self):
        pending = self.ask()
        for op in ['approve','deny','rollback','test']:
            with self.assertRaises(ValueError):
                self.store.request({'id':self.key, 'action':op})
        with self.assertRaises(ValueError):
            self.ask(approved=True)
        with self.assertRaises(ValueError):
            self.store.decide(self.key,pending['digest'],'approve',reviewer='model',receipt='ok')
        self.assertEqual(self.apply(), (pending, False))
        self.assertEqual(self.ask(), pending)
        with self.assertRaises(ValueError):
            self.ask(change='changed')
        self.assertEqual(self.live.read_text(),'original')

    def test_once_and_lost_response(self):
        row = self.ask()
        self.decide(row)
        self.assertTrue(self.apply()[1])
        self.assertFalse(self.apply()[1])
        execute(self.store, self.key, self.gateway)
        self.assertEqual(self.status()['state'],'applied')
        self.assertTrue(self.status()['verified'])
        self.assertFalse(self.apply()[1])
        execute(self.store, self.key, self.gateway)
        self.assertEqual(self.gateway.stops,1)
        self.assertTrue(self.gateway.released)
        self.assertEqual(self.live.read_text(),'updated')
        self.assertEqual((self.store.root/(self.key+'.before')).read_text(),'original')
        with self.assertRaises(ValueError):
            self.decide(row)

    def test_deny(self):
        self.decide(self.ask(),'deny')
        self.assertEqual(self.apply()[0]['state'],'denied')

    def test_expiration_in_queue(self):
        self.decide(self.ask())
        self.apply()
        self.clock += 600
        execute(self.store,self.key,self.gateway)
        self.assertEqual(self.status()['state'],'expired')
        self.assertEqual(self.gateway.stops,0)

    def test_change_before_and_after_review(self):
        row = self.ask()
        self.live.write_text('changed')
        with self.assertRaises(ValueError):
            self.decide(row)
        self.live.write_text('original')
        self.decide(row)
        self.apply()
        self.live.write_text('changed')
        execute(self.store,self.key,self.gateway)
        self.assertEqual(self.status()['state'],'stale')
        self.assertEqual(self.live.read_text(),'changed')

    def test_candidate_tampering(self):
        self.decide(self.ask())
        record = self.store.root/(self.key+'.json')
        data=json.loads(record.read_text())
        data['proposal']['change']='substituted'
        record.write_text(json.dumps(data))
        with self.assertRaises(ValueError):
            self.apply()

    def test_paths_and_scope(self):
        for target in ['../SOUL.md','/SOUL.md','hooks/run','config.yaml','SOUL.md/../SOUL.md']:
            with self.assertRaises((ValueError,OSError)):
                self.ask(target=target)
        self.live.unlink()
        self.live.symlink_to(self.store.root)
        with self.assertRaises(ValueError):
            self.ask()

    def test_rollback_preserves_new_conversation(self):
        memories=self.home/'memories'
        memories.write_text('current')
        self.gateway.starts=[False, True]
        self.decide(self.ask())
        self.apply()
        execute(self.store,self.key,self.gateway)
        self.assertEqual(self.live.read_text(),'original')
        self.assertEqual(self.status()['state'],'rolled-back')
        self.assertEqual(memories.read_text(),'current')

    def test_unsettled_restart_never_repeats(self):
        self.gateway.starts=[False,False]
        self.decide(self.ask())
        self.apply()
        execute(self.store,self.key,self.gateway)
        self.assertEqual(self.status()['state'],'reconcile')
        self.assertTrue((self.store.root/'unsettled').exists())
        self.assertFalse(self.apply()[1])

    def test_isolated_checks_and_limit_only(self):
        path=self.home/'config.yaml'
        path.write_text('agent:\n  max_turns: 32\nkey: private\n')
        with self.assertRaises(ValueError):
            self.ask(target='config.yaml',change=64)
        row=self.ask(target='config.yaml', change=30)
        self.assertNotIn('private',self.store.current(self.store.read(self.key))[4])
        with self.assertRaises(ValueError):
            self.decide(row)
        self.decide(row,tested=True)
        self.apply()
        execute(self.store,self.key,self.gateway)
        self.assertEqual(path.read_text(),'agent:\n  max_turns: 30\nkey: private\n')

    def test_code_requires_tests_and_unknown_plugin_refused(self):
        for name in ('skills/demo','plugins/other'):
            sub=self.home/name
            sub.mkdir(parents=True)
            (sub/'entry.py').write_text('value=1')
        with self.assertRaises(ValueError):
            self.ask(target='plugins/other/entry.py',change='value=2')
        row=self.ask(target='skills/demo/entry.py',change='value=2')
        with self.assertRaises(ValueError):
            self.decide(row)
        self.decide(row, tested=True)

    def test_idle_timeout_has_no_effect(self):
        self.gateway.free=False
        self.decide(self.ask())
        self.apply()
        execute(self.store,self.key,self.gateway)
        self.assertEqual(self.status()['state'],'idle-timeout')
        self.assertEqual(self.live.read_text(),'original')

    def test_same_receipt_cannot_authorize_another_change(self):
        self.decide(self.ask())
        self.key = str(uuid.uuid4())
        row = self.ask(id=self.key)
        with self.assertRaises(ValueError):
            self.decide(row)
        self.assertEqual(self.status()["state"], "pending")

    def test_scripted_skill_requires_test_evidence(self):
        d = self.home / "skills/example"
        d.mkdir(parents=True)
        header = "---\ndescription: Example\n---\n"
        (d / "SKILL.md").write_text(header + "Current")
        (d / "tool.py").write_text("pass")
        row = self.ask(target="skills/example/SKILL.md", change=header + "Revised")
        self.assertEqual(row["kind"], "code")
        with self.assertRaises(ValueError):
            self.decide(row)
