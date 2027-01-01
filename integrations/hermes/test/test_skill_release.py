import json
from pathlib import Path
import sys
import tempfile
import unittest
import uuid
import zipfile

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from profile_changes.review import Store, sha
from skill_inventory import snapshot
from skill_publish import fingerprint, narrow, publish
from skill_release import hashes, package, reconcile, read_tree, write_tree, prepare, verify
from skill_request import submit


class Gateway:
    def __init__(self, start=True):
        self.starts = [start, True]
        self.stops = 0
        self.released = False

    def lease(self, key, lease=None):
        if lease:
            self.released = True
            return True
        return 'lease'

    def ready(self, idle):
        return True

    def start(self):
        return self.starts.pop(0)

    def stop(self):
        self.stops += 1


class SkillRelease(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.active = self.root/'profile/skills/agentx'
        self.tree = {'SKILL.md': b'---\nname: agentx\ndescription: "Example"\n---\nText\n',
                     'references/instance.md': b'One\n', 'references/served.md': b'- Product revision: `abcd1234`\n'}
        write_tree(self.active, self.tree)
        self.cfg = dict(home=str(self.root/'profile'), profile='personal', store=str(self.root/'reviews'),
                        reviewer='operator', ordinaryPlugins=[], ttlSeconds=600)
        self.key = str(uuid.uuid4())
        self.entry = self.active/'SKILL.md'
        self.draft = dict(id=self.key, profile='personal', mode='edit', target='skills/agentx/SKILL.md',
                          before=sha(self.entry.read_bytes()), change=self.entry.read_text()+'New', reason='clarity')

    def test_compose_from_core_and_recheck_stale_plan(self):
        pkg = self.root/'core.zip'
        with zipfile.ZipFile(pkg, 'w') as z:
            for key, value in self.tree.items():
                z.writestr('agentx/'+key, value)
        base = self.root/'baseline'
        base.write_text(json.dumps({'generated': hashes(self.tree)}))
        patch = self.root/'patch'
        patch.write_text('--- a/references/instance.md\n+++ b/references/instance.md\n@@ -1 +1 @@\n-One\n+Two\n')
        hints = self.root/'hints'
        hints.write_text(json.dumps({'skills/agentx/SKILL.md': dict(original=self.draft['before'], prefix='Intro')}))
        stage = self.root/'stage'
        rec = prepare(pkg, patch, hints, self.active, base, stage, 'abc1234')
        self.assertEqual(rec['changes'], ['SKILL.md', 'references/instance.md'])
        verify(stage, self.active, rec['digest'])
        self.entry.write_text('concurrent change')
        with self.assertRaises(ValueError):
            verify(stage, self.active, rec['digest'])

    def test_no_untrusted_archive_path(self):
        pkg = self.root/'bad.zip'
        with zipfile.ZipFile(pkg, 'w') as z:
            z.writestr('agentx/../outside.md', 'Invalid')
        with self.assertRaises(ValueError):
            package(pkg)

    def test_keep_local_on_repeated_updates_and_refuse_concurrent_changes(self):
        local = dict(self.tree, **{'SKILL.md': b'local'})
        next_version = dict(self.tree, **{'references/instance.md': b'New'})
        merged, kept = reconcile(hashes(self.tree), local, next_version)
        self.assertEqual(kept, ['SKILL.md'])
        self.assertEqual(merged['SKILL.md'], b'local')
        self.assertEqual(reconcile(hashes(next_version), merged, next_version)[0], merged)
        with self.assertRaisesRegex(ValueError, 'Concurrent'):
            reconcile(hashes(next_version), merged, dict(next_version, **{'SKILL.md': b'upstream'}))
        with self.assertRaisesRegex(ValueError, 'removed'):
            reconcile(hashes(self.tree), {}, self.tree)

    def test_rollback_and_release(self):
        for start in (False, True):
            with self.subTest(start=start):
                g = Gateway(start)
                pairs = {self.entry: (self.entry.read_bytes(), b'replacement'),
                         self.root/'new': (None, b'new')}
                args = g, pairs, self.root/str(start), fingerprint(pairs), lambda _: None
                if start:
                    self.assertEqual(publish(*args)['state'], 'verified')
                    self.assertEqual(self.entry.read_bytes(), b'replacement')
                else:
                    with self.assertRaisesRegex(RuntimeError, 'Startup'):
                        publish(*args)
                    self.assertEqual(read_tree(self.active), self.tree)
                    self.assertFalse((self.root/'new').exists())
                self.assertTrue(g.released)
                with self.assertRaises(FileExistsError):
                    publish(*args)

    def test_does_not_overwrite_direct_edit(self):
        g = Gateway()
        changes = {self.entry: (self.entry.read_bytes(), b'modified')}
        self.entry.write_text('changed')
        with self.assertRaisesRegex(ValueError, 'Target changed'):
            publish(g, changes, self.root/'tx', fingerprint(changes), lambda _: None)
        self.assertEqual(self.entry.read_text(), 'changed')
        self.assertTrue(g.released)

    def test_selects_only_remaining_skill(self):
        base = self.active.parent
        raw = ('skills:\n  external_dirs:\n    - '+str(base)+'\n').encode()
        write_tree(base/'notes', self.tree)
        updated = narrow(raw, base, 'notes')
        self.assertEqual(narrow(updated, base, 'notes'), updated)
        write_tree(base/'third', self.tree)
        with self.assertRaises(ValueError):
            narrow(raw, base, 'notes')

    def test_draft_is_unapproved_and_history_omits_content(self):
        store = Store(self.cfg)
        row = submit(store, self.draft)
        self.assertEqual('pending', row['state'])
        self.assertEqual(submit(store, self.draft), row)
        self.assertEqual(read_tree(self.active), self.tree)
        for k in ('skills', 'optional-skills'):
            (self.root/'engine'/k).mkdir(parents=True)
        cfg = dict(engine=str(self.root/'engine'), profiles={'personal': dict(
            home=self.cfg['home'], reviews=self.cfg['store'], origins={'agentx': 'product'})})
        inventory = snapshot(cfg)
        receipt = inventory['profiles'][0]['history'][0]
        self.assertEqual(receipt['state'], 'pending')
        self.assertNotIn('clarity', json.dumps(inventory))
        self.assertNotIn('Example', json.dumps(inventory))
        for kwargs in [dict(profile='another'), dict(before='stale'), dict(target='SOUL.md'),
                       dict(target='skills/../SKILL.md'), dict(approved=True)]:
            with self.assertRaises(ValueError):
                submit(store, {**self.draft, **kwargs})

    def test_restoration_requires_verified_backup_and_new_consent(self):
        store = Store(self.cfg)
        submit(store, self.draft)
        old = store.read(self.key)
        restore = dict(self.draft, mode='restore', restore=self.key, id=str(uuid.uuid4()),
                       before=old['proposal']['after'])
        del restore['change']
        with self.assertRaises(ValueError):
            submit(store, restore)
        old.update(state='applied', verified=True, released=True)
        store.save(old)
        backup = store.root / (self.key+'.before')
        backup.write_text('wrong')
        self.entry.write_text(self.draft['change'])
        with self.assertRaisesRegex(ValueError, 'Backup'):
            submit(store, restore)
        backup.write_bytes(self.tree['SKILL.md'])
        self.assertEqual(submit(store, restore)['state'], 'pending')
        self.assertEqual(self.entry.read_text(), self.draft['change'])
