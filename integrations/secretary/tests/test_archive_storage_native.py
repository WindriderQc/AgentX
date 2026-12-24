"""Synthetic metadata only. No host disk, pool, mailbox, or Windows API access."""
from contextlib import nullcontext
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch
import ctypes
import json
import os
import stat
import struct
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import archive_storage_topology as topology
import archive_storage_windows as win
import archive_storage_zfs as zfs
import test_archive_storage_evidence as fixtures

FIRST, SECOND = '5000000000000001', '5000000000000002'
VOLUME = r'\\?\Volume{00112233-4455-6677-8899-aabbccddeeff}'
MOUNT = '10 1 0:42 / /archive rw - zfs tank/archive rw\n'


def node(kind, guid, slot=0, **kwargs):
    return dict(type=kind, guid=guid, id=slot, vdev_stats=[123, 7, 0], **kwargs)


def pool():
    a = node('disk', 3, path=f'/dev/disk/by-id/wwn-0x{FIRST}-part1', devid='ata-first-part1')
    b = node('disk', 4, slot=1, path=f'/dev/disk/by-id/wwn-0x{SECOND}')
    return dict(name='tank', pool_guid=1, vdev_tree=node('root', 1, children=[node('mirror', 2, children=[a, b])]))


def blocks(path):
    return {f'/dev/disk/by-id/wwn-0x{FIRST}-part1': '8:1', '/dev/disk/by-id/ata-first-part1': '8:1',
            f'/dev/disk/by-id/wwn-0x{SECOND}': '8:16'}[str(path)]


def properties(bus=11, vendor=b'Synthetic', model=b'LocalDisk'):
    text = vendor + b'\0' + model + b'\0'
    return struct.pack('<II4B6I', 40, 36 + len(text), 0, 0, 0, 1, 36, 37 + len(vendor),
                       0, 0, bus, 0) + text


def identifiers(*values, kind=3, code=1, association=0):
    raw = b''
    for i, value in enumerate(values):
        data = bytes.fromhex(value)
        next_offset = 0 if i + 1 == len(values) else 16 + len(data)
        raw += struct.pack('<IIHHI', code, kind, len(data), next_offset, association) + data
    return struct.pack('<III', 16, len(raw) + 12, len(values)) + raw


def extent(disk=3, count=1):
    return struct.pack('<I4xI4xqq', count, disk, 4096, 1024**3)


class SyntheticWin32:
    def __init__(self):
        self.extents = [extent()]
        self.wwids = [identifiers(FIRST)]
        self.properties = properties()
        self.opens, self.fds = [], []

    def volume(self, fd):
        self.fds.append(fd)
        return VOLUME

    def open(self, name):
        self.opens.append(name)
        if name not in (VOLUME, r'\\.\PhysicalDrive3'):
            raise AssertionError('Unexpected handle')
        return nullcontext(name)

    def query(self, handle, code, prop=None):
        if handle == VOLUME and code == win.IOCTL_VOLUME_GET_VOLUME_DISK_EXTENTS:
            return self.extents.pop(0) if len(self.extents) > 1 else self.extents[0]
        if handle == r'\\.\PhysicalDrive3':
            if code == win.IOCTL_STORAGE_GET_DEVICE_NUMBER:
                return struct.pack('<III', 7, 3, 0)
            if code == win.IOCTL_STORAGE_QUERY_PROPERTY:
                if prop == 0:
                    return self.properties
                if prop == 2:
                    return self.wwids.pop(0) if len(self.wwids) > 1 else self.wwids[0]
        raise AssertionError('Unexpected device operation')


class NativeMetadataTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.kernel = fixtures.KernelFixture(Path(self.temp.name) / 'kernel')
        self.files = SimpleNamespace(fd=5, files={'source': (6, None, b'')})
        self.config, self.api = pool(), SyntheticWin32()

    def linux(self, fstype='zfs'):
        if fstype == 'zfs':
            self.kernel.default_device = '0:42'
            self.kernel.mounts.write_text(MOUNT)
            if '8:16' not in self.kernel.paths:
                self.kernel.scsi('sdb', '8:16', 'naa.' + SECOND)
        self.kernel.prepare(self.files)
        reader = self.kernel.reader()
        with patch.object(topology, 'KernelMetadata', return_value=reader), \
                patch.object(zfs, 'pool_config', return_value=self.config), patch.object(zfs, 'block_number', blocks):
            return topology.capture(self.files)

    def windows(self):
        with patch.object(win, 'Win32', return_value=self.api), patch.object(sys, 'platform', 'win32'):
            return topology.capture(self.files)

    def held(self, value, code=None):
        proof, signature = value
        self.assertRegex(signature, r'^[a-f0-9]{64}$')
        self.assertEqual(proof['physicalDiskIdsSha256'], [])
        self.assertTrue(proof['blockers'])
        if code:
            self.assertIn(code, proof['blockers'])

    def test_windows_and_zfs_share_existing_global_whole_disk_id(self):
        direct = self.linux('ext4')[0]
        windows = self.windows()[0]
        self.assertEqual(windows, direct)
        self.assertEqual(windows['blockers'], [])
        self.assertEqual(self.api.fds, [5, 5, 6, 6])
        self.assertEqual(self.api.opens, [VOLUME, r'\\.\PhysicalDrive3'] * 2)
        tree = self.linux()[0]
        self.assertEqual(tree['blockers'], [])
        self.assertEqual(len(tree['physicalDiskIdsSha256']), 2)
        self.assertIn(windows['physicalDiskIdsSha256'][0], tree['physicalDiskIdsSha256'])
        for private in ('tank', 'Synthetic', VOLUME, FIRST, SECOND, '/dev/'):
            self.assertNotIn(private, json.dumps([windows, tree]))

    def test_zfs_incomplete_or_unhealthy_tree_never_returns_partial_ids(self):
        for changes in ({'id': 0}, {'type': 'file'}, {'type': 'replacing'}, {'is_log': 1}, {'alloc_bias': 'special'},
                        {'guid': 3}, {'guid': False}, {'l2cache': []}, {'children': []}, {'spares': []},
                        {'vdev_stats': [0, 6, 0]}, {'vdev_stats': [0, 7, 3]}, {'vdev_stats': []},
                        {'devid': 'ata-first-part1'}, {'path': '/dev/sdb'}, {'path': '../relative'},
                        {'path': f'/dev/disk/by-id/wwn-0x{FIRST}-part1'}):
            with self.subTest(changes=changes):
                self.config = pool()
                self.config['vdev_tree']['children'][0]['children'][1].update(changes)
                self.held(self.linux())
        self.config = pool()
        self.config['vdev_tree']['children'] = []
        self.held(self.linux())
        for changes in ({'name': 'unrelated'}, {'pool_guid': 4}, {'vdev_tree': None}, {'vdev_children': 2}):
            self.config = {**pool(), **changes}
            self.held(self.linux())

    def test_zfs_pool_and_device_change_or_excess_refuse(self):
        self.linux()
        (self.kernel.paths['8:16'] / 'wwid').write_text('naa.5000000000000003')
        self.held(self.linux(), 'zfs_device_identity_conflict')
        (self.kernel.paths['8:16'] / 'wwid').write_text('naa.' + SECOND)
        for key, cap in [('MAX_DEPTH', 1), ('MAX_NODES', 3), ('MAX_DISKS', 1)]:
            with patch.object(topology, key, cap):
                self.held(self.linux())
        with patch.object(zfs, 'pool_config', return_value=self.config), patch.object(zfs, 'block_number', blocks):
            pools, reader = {}, self.kernel.reader()
            zfs.pool_disks(reader, 'tank/archive', pools)
            self.config['vdev_tree']['children'][0]['guid'] += 33
            with self.assertRaises(topology.Unqualified) as error:
                zfs.pool_disks(reader, 'tank/archive', pools)
            self.assertEqual(error.exception.code, 'kernel_metadata_changed')

    def test_zfs_raidz_and_opaque_signature(self):
        self.config['vdev_tree']['children'][0].update(type='raidz', nparity=1)
        first = self.linux()
        self.assertEqual(first[0]['blockers'], [])
        self.config['vdev_tree']['vdev_stats'][0] += 123
        self.assertEqual(first, self.linux())  # activity counters are not identity
        self.config['vdev_tree']['children'][0]['guid'] = 8
        self.assertNotEqual(first[1], self.linux()[1])
        self.config['vdev_tree']['children'][0]['nparity'] = 2
        self.held(self.linux())

    def test_zfs_live_port_selects_only_mounted_dataset_and_requires_native_metadata(self):
        fs = SimpleNamespace(name='tank/archive', type=1)
        active = SimpleNamespace(name='tank', status='ONLINE', config=self.config)
        api = SimpleNamespace(get_dataset=lambda name: fs, get=lambda name: active)
        binding = SimpleNamespace(ZFS=lambda: nullcontext(api), DatasetType=SimpleNamespace(FILESYSTEM=1))
        with patch.dict(sys.modules, libzfs=binding):
            self.assertEqual(zfs.pool_config('tank/archive', 'tank'), self.config)
            with self.assertRaises(topology.Unqualified): zfs.pool_config('tank/other', 'tank')
            active.status = 'DEGRADED'
            with self.assertRaises(topology.Unqualified): zfs.pool_config('tank/archive', 'tank')
        with patch.dict(sys.modules, libzfs=None):
            with self.assertRaises(topology.Unqualified) as error: zfs.pool_config('tank/archive', 'tank')
            self.assertEqual(error.exception.code, 'zfs_metadata_unavailable')
        for name in ('tank@old', 'tank/../escape', '-x', 'tank/with space', 'a' * 256):
            with patch.object(zfs, 'pool_config', side_effect=AssertionError('No query')):
                with self.assertRaises(topology.Unqualified): zfs.pool_disks(None, name, {})
        with patch.object(os, 'stat', return_value=SimpleNamespace(st_mode=stat.S_IFREG)):
            with self.assertRaises(topology.Unqualified): zfs.block_number('synthetic-file')

    def test_native_windows_port_cannot_supply_drive_or_issue_writes(self):
        api = win.Win32.__new__(win.Win32)
        opened, closed = [], []
        api.handle = lambda fd: fd + 100

        def final(handle, buffer, length, flag):
            self.assertEqual((handle, flag), (105, 1))
            buffer.value = VOLUME + '\\source'
            return len(buffer.value)

        def info(handle, _name, _size, _serial, _maximum, _flags, fs, _capacity):
            fs.value = 'NTFS'
            return True

        def control(handle, code, request, length, result, capacity, size, overlapped):
            self.assertEqual((handle, code, length, capacity), (10, win.IOCTL_STORAGE_QUERY_PROPERTY, 12, 65536))
            self.assertEqual(request.raw[:12], struct.pack('<III', 2, 0, 0))
            self.assertIsNone(overlapped)
            data = identifiers(FIRST)
            result[:len(data)] = data
            ctypes.cast(size, ctypes.POINTER(win.wintypes.DWORD)).contents.value = len(data)
            return True

        api.final, api.info, api.control = final, info, control
        api.create = lambda *args: opened.append(args) or 10
        api.close = lambda handle: closed.append(handle) or True
        with api.open(api.volume(5)) as handle:
            self.assertEqual(api.query(handle, win.IOCTL_STORAGE_QUERY_PROPERTY, 2), identifiers(FIRST))
        self.assertEqual(opened, [(VOLUME, 0, 7, None, 3, 0, None)])
        self.assertEqual(closed, [10])
        api.control = lambda *args: False
        with self.assertRaises(topology.Unqualified), api.open(VOLUME) as handle:
            api.query(handle, win.IOCTL_VOLUME_GET_VOLUME_DISK_EXTENTS)
        self.assertEqual(closed, [10, 10])
        api.info = lambda *args: False
        with self.assertRaises(topology.Unqualified): api.volume(5)

    def test_windows_volume_binding_and_bounds(self):
        self.assertEqual(win.VOLUME_PREFIX.match(VOLUME + '\\dir').group(1), VOLUME)
        for invalid in (r'\\server\share', r'D:\file', r'\\?\UNC\server\share', VOLUME + 'suffix'):
            self.assertIsNone(win.VOLUME_PREFIX.match(invalid))
        for spans in ([extent(count=2)], [extent(), extent(4), extent()], [extent()[:-1]], [b'']):
            self.api.extents = list(spans)
            self.held(self.windows())
        self.api.extents = [extent()]
        self.api.wwids = [identifiers(FIRST), identifiers(SECOND)]
        self.held(self.windows(), 'kernel_metadata_changed')
        with patch.object(self.api, 'volume', side_effect=[VOLUME, 'changed', VOLUME, VOLUME]):
            self.held(self.windows(), 'kernel_metadata_changed')
        with patch.object(self.api, 'query', side_effect=PermissionError('not readable')):
            self.held(self.windows(), 'kernel_metadata_unavailable')

    def test_windows_no_transport_or_weak_id_fallback(self):
        for raw in (properties(bus=16), properties(bus=17), properties(bus=9), properties(bus=7),
                    properties(model=b'Virtual Disk'), properties(model=b'NVMe'), properties()[:-1],
                    properties(vendor=b'unknown')):
            self.api.properties = raw
            self.held(self.windows())
        self.api.properties = properties()
        for raw in (identifiers(), identifiers(FIRST, SECOND), identifiers(FIRST, association=1),
                    identifiers(FIRST, kind=1), identifiers(FIRST, code=2), identifiers('00' * 8),
                    identifiers(FIRST)[:-1], identifiers(FIRST) + b'x', identifiers('11'),
                    identifiers(*[FIRST] * 33)):
            self.api.wwids = [raw]
            self.held(self.windows())
        repeated = bytearray(identifiers(FIRST, FIRST))
        struct.pack_into('<H', repeated, 22, 0)
        self.api.wwids = [bytes(repeated)]
        self.held(self.windows(), 'windows_identifier_invalid')
        self.assertEqual(win.disk_id(identifiers(FIRST, kind=2)), topology.whole_disk_id('eui.' + FIRST))

    def test_no_storage_reader_bypasses_native_restoration_custody(self):
        with patch.object(fixtures.disk, 'NATIVE_PLATFORM', False), \
                patch.object(topology, 'capture', side_effect=AssertionError('No observations')):
            with self.assertRaises(fixtures.ReviewPacketError) as error:
                fixtures.evidence.probe('/unread', fixtures.MID, fixtures.TID, 'f' * 64,
                                        '04c70414-a037-4614-9d23-19e4b1235172')
            self.assertEqual(error.exception.status, 503)
            self.assertEqual(error.exception.code, 'SECRETARY_REVIEW_PACKET_UNSUPPORTED')



@unittest.skipUnless(fixtures.disk.NATIVE_PLATFORM and fixtures.disk.RENAME_NOREPLACE is not None,
                     'Native restoration requires Linux custody')
class ZfsRestorationTests(unittest.TestCase):
    save = fixtures.StorageEvidenceTests.save
    set_raw = fixtures.StorageEvidenceTests.set_raw
    empty_scratch = fixtures.StorageEvidenceTests.empty_scratch
    graph_files = fixtures.StorageEvidenceTests.graph_files
    probe = fixtures.StorageEvidenceTests.probe

    def setUp(self):
        fixtures.StorageEvidenceTests.setUp(self)
        self.kernel = fixtures.KernelFixture(Path(self.temp.name) / 'kernel')
        self.kernel.default_device = '0:42'
        self.kernel.mounts.write_text(MOUNT)
        self.kernel.scsi('sdb', '8:16', 'naa.' + SECOND)
        self.config = pool()

    def test_complete_restoration_checks_all_zfs_descriptors_twice(self):
        with patch.object(zfs, 'pool_config', return_value=self.config) as read, patch.object(zfs, 'block_number', blocks):
            proof = self.probe(self.kernel)
        fixtures.StorageEvidenceTests.observed(self, proof, count=2)
        self.assertEqual(read.call_count, 2 * (1 + proof['storage']['files']))
        self.assertTrue(all(call.args == ('tank/archive', 'tank') for call in read.call_args_list))
        self.assertNotIn('tank', json.dumps(proof))
        self.assertNotIn(FIRST, json.dumps(proof))

    def test_pool_replacement_with_same_disk_ids_invalidates_both_observations(self):
        def replace(files, pass_number):
            if pass_number == 2:
                self.config['pool_guid'] = self.config['vdev_tree']['guid'] = 1234

        with patch.object(zfs, 'pool_config', return_value=self.config), patch.object(zfs, 'block_number', blocks):
            proof = self.probe(self.kernel, mutate=replace)
        fixtures.StorageEvidenceTests.unqualified(self, proof, 'kernel_metadata_changed')


if __name__ == '__main__':
    unittest.main()
