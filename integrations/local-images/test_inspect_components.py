import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch


SCRIPT = Path(__file__).with_name('inspect_components.py')
spec = importlib.util.spec_from_file_location('inspect_components', SCRIPT)
inventory = importlib.util.module_from_spec(spec)
spec.loader.exec_module(inventory)


def sha(data):
    return hashlib.sha256(data).hexdigest()


def tensor(dtype='F16', shape=(2,), offsets=(0, 4)):
    return {'dtype': dtype, 'shape': list(shape), 'data_offsets': list(offsets)}


def pack(header, payload=b'data'):
    data = header if isinstance(header, bytes) else json.dumps(header).encode()
    data += b' ' * (-len(data) % 8)
    return len(data).to_bytes(8, 'little') + data + payload


class ComponentInspectionTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.metadata = self.root / 'worker.json'
        self.metadata.write_bytes(b'{"node":{}}\n')
        self.version = self.root / 'comfyui_version.py'
        self.version.write_text("__version__ = '0.1.2'\nraise RuntimeError('must not run')\n")
        self.data = pack({'one': tensor(), '__metadata__': {'format': 'fixture'}})
        self.expected = {'file': 'diffusion_models/item.safetensors', 'sha256': sha(self.data), 'bytes': len(self.data)}
        self.path = self.root / 'models' / self.expected['file']
        self.path.parent.mkdir(parents=True)
        self.path.write_bytes(self.data)

    def inspect(self):
        return inventory.inspect_component(self.root, self.expected, True)

    def run_cli(self, components, *flags, success=True):
        raw = components if isinstance(components, bytes) else json.dumps({'components': components}).encode()
        response = subprocess.run([sys.executable, '-B', str(SCRIPT), '--root', str(self.root),
                                   '--object-info', str(self.metadata), *flags], input=raw, capture_output=True)
        self.assertNotIn(str(self.root).encode(), response.stdout + response.stderr)
        if not success:
            self.assertEqual(response.returncode, 2)
            self.assertEqual(response.stdout, b'')
            return
        self.assertEqual(response.returncode, 0, response.stderr)
        self.assertEqual(response.stderr, b'')
        return json.loads(response.stdout)

    def test_cli_reports_structural_and_digest_checks_separately(self):
        manifest = {'primary': dict(self.expected, note='ignored'), 'missing': dict(self.expected, file='vae/v.safetensors')}
        result = self.run_cli(manifest)
        self.assertEqual(result['schema'], 'agentx.image-inventory.v1')
        self.assertEqual(result['objectInfoSha256'], sha(self.metadata.read_bytes()))
        self.assertEqual(result['runtimeVersion'], '0.1.2')
        self.assertEqual(result['components']['missing']['status'], 'missing')
        self.assertEqual(result['components']['primary'], dict(self.expected, sha256=None, dtypes=['F16'],
                                                               status='header-only', tensorCount=1))
        verified = self.run_cli(manifest, '--hash')['components']['primary']
        self.assertEqual(verified, dict(self.expected, dtypes=['F16'], status='verified', tensorCount=1))

    def test_version_and_schema_fail_closed_without_executing_python(self):
        self.version.write_text("__version__ = str(1)\n")
        self.metadata.write_bytes(b'{"x":1,"x":2}')
        result = self.run_cli({'first': self.expected})
        self.assertIsNone(result['runtimeVersion'])
        self.assertIsNone(result['objectInfoSha256'])
        self.version.unlink()
        self.metadata.unlink()
        self.assertIsNone(inventory.runtime_version(self.root))
        self.assertIsNone(inventory.schema_digest(self.metadata))

    def test_installed_symlinks_are_allowed_and_never_expose_their_target(self):
        target = self.root / 'private-name'
        self.path.rename(target)
        self.path.symlink_to(target)
        result = self.run_cli({'primary': self.expected}, '--hash')
        self.assertEqual(result['components']['primary']['status'], 'verified')
        self.assertNotIn(target.name, json.dumps(result))
        target.unlink()
        self.assertEqual(self.inspect()['status'], 'missing')

    def test_unsafe_paths_and_bad_expectations_are_rejected_before_reading(self):
        for path in ('/etc/example.safetensors', 'vae/../item.safetensors', 'text_encoders/base/file.safetensors',
                     'text_encoders/.hidden.safetensors', 'other/item.safetensors', 'vae/item.bin',
                     'vae//v.safetensors', 'vae/back\\slash.safetensors', 'vae/line.safetensors\n'):
            with self.subTest(path=path), self.assertRaises(ValueError):
                inventory.components_from(json.dumps({'components': {'bad': dict(self.expected, file=path)}}).encode())
        for changes in ({'bytes': True}, {'bytes': 0}, {'bytes': 2**53}, {'sha256': 'x' * 64}, {'sha256': []}):
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                inventory.components_from(json.dumps({'components': {'bad': dict(self.expected, **changes)}}).encode())
        self.run_cli(b'{"components":{"x":{}, "x":{}}}', success=False)
        self.run_cli({'../private': self.expected}, success=False)
        self.run_cli({}, success=False)
        self.run_cli(b' ' * (inventory.MAX_MANIFEST + 1), success=False)

    def test_bad_headers_are_per_file_and_do_not_suppress_other_results(self):
        bad = dict(self.expected, file='diffusion_models/other.safetensors')
        self.path.with_name('other.safetensors').write_bytes(pack({'value': tensor(shape=(3,))}))
        results = self.run_cli({'bad': bad, 'good': self.expected}, '--hash')['components']
        self.assertEqual(results['bad']['status'], 'invalid')
        self.assertEqual(results['bad']['reason'], 'invalid-header')
        self.assertIsNone(results['bad']['sha256'])
        self.assertEqual(results['good']['status'], 'verified')

    def test_default_only_reads_header_and_supports_packed_types_and_scalars(self):
        raw = pack({'last': tensor('F6_E2M3', (4,), (3, 6)), 'empty': tensor('BF16', (1, 0), (1, 1)),
                    'middle': tensor('F4', (2, 2), (1, 3)), 'scalar': tensor('I8', (), (0, 1))}, b'a' * 6)
        stream = io.BytesIO(raw)
        self.assertEqual(inventory.header_info(stream, len(raw)), (['BF16', 'F4', 'F6_E2M3', 'I8'], 4))
        self.assertEqual(stream.tell(), len(raw) - 6)
        with patch.object(inventory, 'stream_digest', side_effect=AssertionError):
            self.assertEqual(inventory.inspect_component(self.root, self.expected, False)['status'], 'header-only')

    def test_invalid_shapes_metadata_lengths_and_gaps_are_rejected(self):
        cases = [
            b'bad', (inventory.MAX_HEADER + 1).to_bytes(8, 'little'), self.data[:-1], self.data + b'!',
            pack(b'{'), pack(b'\xff'), pack(b'{"one":{},"one":{}}'), pack(b'{"one":{"dtype":"I8","dtype":"F16","shape":[2],"data_offsets":[0,4]}}'),
            pack({'__metadata__': {'dir': 0}, 'one': tensor()}), pack({'one': None}), pack({'one': tensor(['I8'])}),
            pack({'one': tensor('unsupported')}), pack({'one': tensor('F4', (7,))}),
            pack({'one': tensor(shape=(True, 2))}), pack({'one': tensor(shape=(-2, -1))}),
            pack({'one': tensor(shape=(0, 2**64), offsets=(0, 0))}, b''),
            pack({'one': tensor(offsets=(False, 4))}), pack({'one': tensor(offsets=(3, 0))}),
            pack({'one': tensor(offsets=(0,))}), pack({'one': tensor(offsets=(1, 5))}, b'12345'),
            pack({'x': tensor(), 'y': tensor()}), pack({'x': tensor(), 'y': tensor(offsets=(5, 9))}, b'123456789'),
        ]
        for index, data in enumerate(cases):
            with self.subTest(index=index):
                self.path.write_bytes(data)
                self.assertEqual(self.inspect()['status'], 'invalid')

    def test_actual_digest_is_retained_when_expected_digest_or_length_is_wrong(self):
        replacement = self.data[:-4] + b'else'
        self.path.write_bytes(replacement)
        result = self.inspect()
        self.assertEqual((result['status'], result['reason'], result['sha256']), ('invalid', 'hash-mismatch', sha(replacement)))
        self.expected['bytes'] += 1
        self.assertEqual(self.inspect()['reason'], 'size-mismatch')

    def test_change_during_hash_rejects_unstable_digest(self):
        original = inventory.stream_digest

        def replace(stream, size):
            digest = original(stream, size)
            next_path = self.path.with_suffix('.new')
            next_path.write_bytes(self.data)
            os.replace(next_path, self.path)
            return digest

        with patch.object(inventory, 'stream_digest', replace):
            result = self.inspect()
        self.assertEqual((result['status'], result['reason']), ('invalid', 'unstable-file'))
        self.assertIsNone(result['sha256'])

    def test_non_regular_files_are_rejected(self):
        self.path.unlink()
        self.path.mkdir()
        self.assertEqual(self.inspect()['status'], 'invalid')
        if hasattr(os, 'mkfifo'):
            self.path.rmdir()
            os.mkfifo(self.path)
            self.assertEqual(self.inspect()['status'], 'invalid')


if __name__ == '__main__':
    unittest.main()
