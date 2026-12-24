"""Resolve descriptor-selected OpenZFS mounts through the live local pool.

Only unambiguous, online trees with persistent WWN links qualify. A vdev
GUID, path or pool name on its own is never a physical disk identity.
"""
from __future__ import annotations

import os
from pathlib import Path
import re
import stat

import archive_storage_topology as topology
from archive_storage_topology import Unqualified

DATASET = re.compile(r'[A-Za-z][A-Za-z0-9_.:-]*(?:/[A-Za-z0-9_][A-Za-z0-9_.:-]*)*')
WWN_LINK = re.compile(r'wwn-0x([a-fA-F0-9]{16}|[a-fA-F0-9]{32})(?:-part[1-9][0-9]{0,7})?')
HEALTHY = 7  # OpenZFS vdev_state_t VDEV_STATE_HEALTHY


def pool_config(dataset, name):
    """Read active state through py-libzfs. Never import a pool or use its cachefile."""
    try:
        import libzfs
        with libzfs.ZFS() as zfs:
            fs = zfs.get_dataset(dataset)
            if fs.name != dataset or fs.type != libzfs.DatasetType.FILESYSTEM:
                raise Unqualified('zfs_dataset_invalid')
            pool = zfs.get(name)
            if pool.name != name or pool.status != 'ONLINE':
                raise Unqualified('zfs_pool_unqualified')
            return pool.config
    except Unqualified:
        raise
    except Exception:
        # No binding, unsupported ABI, native refusal and inaccessible pools
        # are all unavailable. Never expose a native exception or a pool name.
        raise Unqualified('zfs_metadata_unavailable') from None


def block_number(path):
    info = os.stat(path)
    if not stat.S_ISBLK(info.st_mode):
        raise Unqualified('zfs_vdev_invalid')
    return f'{os.major(info.st_rdev)}:{os.minor(info.st_rdev)}'


def leaf_disk(node, metadata, seen):
    path = node.get('path')
    if not isinstance(path, str) or not path.startswith('/dev/disk/by-id/'):
        raise Unqualified('zfs_device_identity_unavailable')
    name = path.removeprefix('/dev/disk/by-id/')
    match = WWN_LINK.fullmatch(name)
    if not match:
        raise Unqualified('zfs_device_identity_unavailable')
    number = block_number(path)
    # OpenZFS can store a second persistent link (e.g. ata-...) in devid.
    # Require both device numbers to agree whenever that link is present.
    devid = node.get('devid')
    if 'devid' in node and (not isinstance(devid, str)
                            or not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9._:+-]{0,254}', devid)
                            or block_number(Path('/dev/disk/by-id') / devid) != number):
        raise Unqualified('zfs_device_identity_conflict')
    ids = topology.disks(metadata, number, seen, set())
    # A stale link, storage stack, namespace or unknown WWID must not
    # silently resolve to a different disk than the one named in the pool.
    expected = topology.whole_disk_id('NAA.' + match[1])
    if ids != {expected} or block_number(path) != number:
        raise Unqualified('zfs_device_identity_conflict')
    return number, expected


def valid_guid(value):
    return type(value) is int and 0 < value < 2**64


def pool_disks(metadata, dataset, pools):
    if not isinstance(dataset, str) or len(dataset) > 255 or not DATASET.fullmatch(dataset):
        raise Unqualified('zfs_dataset_invalid')
    name = dataset.partition('/')[0]
    config = pool_config(dataset, name)
    if not isinstance(config, dict) or config.get('name') != name or not valid_guid(config.get('pool_guid')):
        raise Unqualified('zfs_pool_unqualified')
    tree = config.get('vdev_tree')
    if not isinstance(tree, dict) or tree.get('type') != 'root' or tree.get('guid') != config['pool_guid']:
        raise Unqualified('zfs_pool_unqualified')
    seen, guids, ids, records = {}, set(), set(), []

    def visit(node, depth, slot):
        if len(guids) >= topology.MAX_NODES or depth > topology.MAX_DEPTH:
            raise Unqualified('device_topology_too_large')
        if not isinstance(node, dict) or not valid_guid(node.get('guid')) or node['guid'] in guids:
            raise Unqualified('zfs_vdev_invalid')
        if type(node.get('id')) is not int or node['id'] != slot:
            raise Unqualified('zfs_vdev_invalid')
        guids.add(node['guid'])
        stats = node.get('vdev_stats')
        if not isinstance(stats, list) or len(stats) < 3 or type(stats[1]) is not int or stats[1] != HEALTHY \
                or type(stats[2]) is not int or stats[2] != 0:
            raise Unqualified('zfs_vdev_unhealthy')
        # Auxiliary devices and partial/transitional or unrecognized trees
        # cannot be omitted from the whole-device union.
        if any(key in node for key in ('spares', 'l2cache', 'alloc_bias', 'is_spare',
                                        'removing', 'removed', 'is_hole', 'offline', 'faulted', 'degraded',
                                        'not_present', 'resilver_txg', 'rebuild_txg', 'unspare')) \
                or type(node.get('is_log', 0)) is not int or node.get('is_log', 0) != 0:
            raise Unqualified('zfs_vdev_unsupported')
        kind = node.get('type')
        if kind == 'disk' and 'children' not in node:
            number, disk = leaf_disk(node, metadata, seen)
            if disk in ids:
                raise Unqualified('device_topology_ambiguous')
            ids.add(disk)
            if len(ids) > topology.MAX_DISKS:
                raise Unqualified('device_topology_too_large')
            records.append((depth, kind, node['guid'], node['path'], node.get('devid'), number, disk))
            return
        if kind not in ('mirror', 'raidz') and (depth or kind != 'root'):
            raise Unqualified('zfs_vdev_unsupported')
        children = node.get('children')
        if not isinstance(children, list) or not 1 <= len(children) <= topology.MAX_DISKS \
                or (kind != 'root' and len(children) < 2) or 'path' in node:
            raise Unqualified('zfs_vdev_invalid')
        if kind == 'root' and 'vdev_children' in config and (
                type(config['vdev_children']) is not int or config['vdev_children'] != len(children)):
            raise Unqualified('zfs_vdev_invalid')
        if kind == 'raidz':
            parity = node.get('nparity')
            if type(parity) is not int or not 1 <= parity <= 3 or parity >= len(children):
                raise Unqualified('zfs_vdev_invalid')
        records.append((depth, kind, node['guid'], len(children), node.get('nparity') if kind == 'raidz' else None))
        for index, child in enumerate(children):
            visit(child, depth + 1, index)

    visit(tree, 0, 0)
    if pools.setdefault(name, records) != records:
        raise Unqualified('kernel_metadata_changed')
    metadata.observations.append(('zfs', dataset, records))
    return ids
