import json
from pathlib import Path
import sys
import tempfile
import unittest

import yaml

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from skill_selection import plan, origin, tree_hash, fingerprint, publish, preserved


class Service:
    def __init__(self, ok):
        self.starts = [ok, True]
        self.released = False

    def start(self):
        return self.starts.pop(0)

    def stop(self):
        pass

    def ready(self, idle):
        return True

    def lease(self, key, identifier=None):
        if identifier:
            self.released = True
            return True
        return 'lease'


class Selection(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        self.home = self.root/'profile'
        self.engine = self.root/'engine'
        self.policy = dict(profile='demo', home=str(self.home))
        self.skills = self.home/'skills'
        self.manifest = self.skills/'.bundled_manifest'
        self.config = self.home/'config.yaml'
        self.settings = dict(schema=1, profile='demo', entries=[])
        self.file(self.engine/'skills/core/SKILL.md', b'base')
        (self.skills/'.archive').mkdir(parents=True)
        for name, action in [('old', 'archive'), ('park', 'disable'), ('keep', 'update')]:
            key = f'tools/{name}/SKILL.md'
            installed = self.file(self.skills/key, b'v1')
            row = dict(path=key, installed=tree_hash(installed), action=action)
            if action != 'archive':
                source = self.file(self.engine/'optional-skills'/key, b'v2')
                if action == 'update':
                    row['source'] = tree_hash(source)
            self.settings['entries'].append(row)
        self.manifest.write_text("keep:" + origin(b'v1') + "\n")
        self.config.write_text('other: 4\nskills:\n  external_dirs: []\n  platform_disabled: {}\n')

    def file(self, path, value):
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(value)
        return path

    def prepare(self, phase='disable'):
        return plan(self.policy, self.engine, self.settings, phase)

    def run_phase(self, phase, ok=True):
        changes, moves = self.prepare(phase)
        g = Service(ok)
        try:
            row = publish(g, changes, self.root/phase, fingerprint(changes, moves),
                          lambda _: None, archives=moves)
            self.assertEqual(row['state'], 'verified')
        finally:
            self.assertTrue(g.released)

    def test_separate_reversible_phases(self):
        with self.assertRaises(ValueError):
            self.prepare('archive')
        self.run_phase('disable')
        self.assertEqual(yaml.safe_load(self.config.read_bytes())['skills']['disabled'], ['old', 'park'])
        self.assertEqual(self.manifest.read_text(), "keep:" + origin(b'v2') + "\n")
        self.run_phase('archive')
        self.assertEqual((self.skills/'.archive/old/SKILL.md').read_bytes(), b'v1')
        self.assertFalse((self.skills/'tools/old').exists())
        self.assertEqual((self.skills/'tools/park/SKILL.md').read_bytes(), b'v1')
        self.assertEqual((self.skills/'tools/keep/SKILL.md').read_bytes(), b'v2')
        self.assertEqual(yaml.safe_load(self.config.read_bytes()), dict(
            other=4, skills=dict(external_dirs=[], platform_disabled={}, disabled=['park'])))

    def test_rollback_and_occupied_archive(self):
        self.run_phase('disable')
        before = self.config.read_bytes()
        with self.assertRaisesRegex(RuntimeError, 'Startup failed'):
            self.run_phase('archive', False)
        self.assertEqual(self.config.read_bytes(), before)
        self.assertEqual((self.skills/'tools/old/SKILL.md').read_bytes(), b'v1')
        (self.skills/'.archive/old').mkdir()
        with self.assertRaises(ValueError):
            self.prepare('archive')

    def test_update_blocks_unreviewed_files_and_links(self):
        self.file(self.skills/'tools/keep/notes.md', b'new')
        with self.assertRaises(ValueError):
            self.prepare()
        (self.skills/'tools/keep/notes.md').unlink()
        local = self.skills/'tools/keep/SKILL.md'
        other = self.file(self.root/'external', local.read_bytes())
        original = preserved(local)
        local.unlink()
        local.symlink_to(other)
        self.assertNotEqual(preserved(local), original)
        with self.assertRaises(ValueError):
            self.prepare()

    def test_old_copy_must_not_be_distributed_or_hub_managed(self):
        self.file(self.engine/'skills/tools/old/SKILL.md', b'new')
        with self.assertRaises(ValueError):
            self.prepare()
        (self.engine/'skills/tools/old/SKILL.md').unlink()
        self.file(self.skills/'.hub/lock.json', json.dumps(dict(installed=dict(old={}))).encode())
        with self.assertRaises(ValueError):
            self.prepare()

    def test_update_only_preflight_does_not_need_a_config_change(self):
        from contextlib import redirect_stdout
        import io
        import os
        import pwd
        from unittest.mock import patch
        from skill_selection import main

        self.settings['entries'] = [self.settings['entries'][-1]]
        self.policy['reviewer'] = pwd.getpwuid(os.getuid()).pw_name
        policy = self.file(self.root/'policy.json', json.dumps(self.policy).encode())
        selection = self.file(self.root/'selection.json', json.dumps(self.settings).encode())
        dest = self.root/'run'
        args = ['tool', str(policy), str(self.engine), str(selection), str(dest), 'disable']
        out = io.StringIO()
        with patch.object(sys, 'argv', args), redirect_stdout(out):
            main()
        report = json.loads(out.getvalue())
        self.assertEqual(report['disabled'], [])
        self.assertNotIn('config.yaml', report['files'])
        self.assertFalse(dest.exists())
        self.assertEqual((self.skills/'tools/keep/SKILL.md').read_bytes(), b'v1')
