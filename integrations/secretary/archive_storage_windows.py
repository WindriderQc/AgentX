"""Local Win32 disk observation under retained native file handles.

This internal reader cannot restore an archive or establish machine identity.
The review producer's separate native custody prerequisites still apply.
"""
from __future__ import annotations

from contextlib import contextmanager
import ctypes
from ctypes import wintypes
import re
import struct

from archive_storage_topology import Unqualified, hardware_text, whole_disk_id

VOLUME_PREFIX = re.compile(r'^(\\\\\?\\Volume\{[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\})\\', re.I)
MAX_REPLY = 65536
IOCTL_VOLUME_GET_VOLUME_DISK_EXTENTS = 0x00560000
IOCTL_STORAGE_GET_DEVICE_NUMBER = 0x002D1080
IOCTL_STORAGE_QUERY_PROPERTY = 0x002D1400
DEVICE_PROPERTY, DEVICE_ID_PROPERTY = 0, 2
DIRECT_BUSES = {3, 10, 11}  # ATA, SAS, SATA. No bridge or NVMe namespace inference.


def extent(raw):
    # VOLUME_DISK_EXTENTS has 8-byte alignment, including on Win32.
    if len(raw) != 32:
        raise Unqualified('windows_extent_unqualified')
    count, number, offset, size = struct.unpack('<I4xI4xqq', raw)
    if count != 1 or number > 65535 or offset < 0 or size <= 0 or offset + size >= 2**63:
        raise Unqualified('windows_extent_unqualified')
    return number, offset, size


def descriptor(raw, minimum):
    if not minimum <= len(raw) <= MAX_REPLY:
        raise Unqualified('windows_descriptor_invalid')
    version, size = struct.unpack_from('<II', raw)
    if not minimum <= version <= size or size != len(raw):
        raise Unqualified('windows_descriptor_invalid')


def device_properties(raw):
    descriptor(raw, 40)
    device_type, _, removable, _, vendor, product, _, _, bus, private = struct.unpack_from('<4B6I', raw, 8)
    if device_type or removable or bus not in DIRECT_BUSES:
        raise Unqualified('device_transport_unsupported')
    if private > len(raw) - 36 or vendor == product or b'\0' not in raw[min(vendor, product):max(vendor, product)]:
        raise Unqualified('windows_descriptor_invalid')

    def field(offset):
        if not 36 <= offset < len(raw):
            raise Unqualified('windows_descriptor_invalid')
        end = raw.find(b'\0', offset)
        if not offset < end <= offset + 256:
            raise Unqualified('windows_descriptor_invalid')
        return hardware_text(raw[offset:end].decode('ascii'))

    manufacturer, model = field(vendor), field(product)
    if 'NVME' in manufacturer + ' ' + model:
        raise Unqualified('device_transport_unsupported')
    return bus, manufacturer, model


def disk_id(raw):
    """Use one unambiguous binary device-associated SCSI VPD page 83 ID."""
    descriptor(raw, 16)
    count, = struct.unpack_from('<I', raw, 8)
    if not 1 <= count <= 32:
        raise Unqualified('windows_identifier_invalid')
    offset, found = 12, set()
    for index in range(count):
        if offset + 16 > len(raw):
            raise Unqualified('windows_identifier_invalid')
        code, kind, size, following, association = struct.unpack_from('<IIHHI', raw, offset)
        end = offset + 16 + size
        if not size or end > len(raw) or association not in (0, 1, 2) or code not in (1, 2, 3):
            raise Unqualified('windows_identifier_invalid')
        if index + 1 == count:
            if following or len(raw) - end > 3 or any(raw[end:]):
                raise Unqualified('windows_identifier_invalid')
        elif not 16 + size <= following <= 16 + size + 3 or following % 4 \
                or offset + following >= len(raw) or any(raw[end:offset + following]):
            raise Unqualified('windows_identifier_invalid')
        if association == 0:
            if code != 1 or kind not in (2, 3) or size not in ((8, 12, 16) if kind == 2 else (8, 16)):
                raise Unqualified('windows_identifier_invalid')
            found.add(whole_disk_id(('EUI.' if kind == 2 else 'NAA.') + raw[offset + 16:end].hex()))
        offset += following
    if len(found) != 1:
        raise Unqualified('device_topology_ambiguous')
    return found.pop()


class Win32:
    """No command interpreter, drive-letter lookup, path fallback or write access."""
    def __init__(self):
        from msvcrt import get_osfhandle
        self.handle = get_osfhandle
        kernel = ctypes.WinDLL('kernel32', use_last_error=True)
        name, output = wintypes.LPCWSTR, wintypes.LPWSTR
        handle, dword, pointer = wintypes.HANDLE, wintypes.DWORD, ctypes.c_void_p
        self.final = kernel.GetFinalPathNameByHandleW
        self.final.argtypes = [handle, output, dword, dword]
        self.final.restype = dword
        self.info = kernel.GetVolumeInformationByHandleW
        self.info.argtypes = [handle, output, dword, pointer, pointer, pointer, output, dword]
        self.info.restype = wintypes.BOOL
        self.create = kernel.CreateFileW
        self.create.argtypes = [name, dword, dword, pointer, dword, dword, handle]
        self.create.restype = handle
        self.control = kernel.DeviceIoControl
        self.control.argtypes = [handle, dword, pointer, dword, pointer, dword, pointer, pointer]
        self.control.restype = wintypes.BOOL
        self.close = kernel.CloseHandle
        self.close.argtypes = [handle]
        self.close.restype = wintypes.BOOL

    def volume(self, fd):
        handle = self.handle(fd)
        path, fs = ctypes.create_unicode_buffer(4096), ctypes.create_unicode_buffer(32)
        length = self.final(handle, path, len(path), 1)  # VOLUME_NAME_GUID
        if not 0 < length < len(path) or not self.info(handle, None, 0, None, None, None, fs, len(fs)):
            raise Unqualified('windows_volume_unavailable')
        match = VOLUME_PREFIX.match(path.value)
        if not match or fs.value != 'NTFS':
            raise Unqualified('mount_type_unsupported')
        return match[1]

    @contextmanager
    def open(self, name):
        handle = self.create(name, 0, 7, None, 3, 0, None)  # identify only, shared, OPEN_EXISTING
        if handle in (None, ctypes.c_void_p(-1).value):
            raise Unqualified('windows_metadata_unavailable')
        try:
            yield handle
        finally:
            if not self.close(handle):
                raise Unqualified('windows_metadata_unavailable')

    def query(self, handle, ioctl, prop=None):
        request = struct.pack('<III', prop, 0, 0) if prop is not None else b''
        data = ctypes.create_string_buffer(request) if request else None
        size, result = wintypes.DWORD(), ctypes.create_string_buffer(MAX_REPLY)
        if not self.control(handle, ioctl, data, len(request), result, MAX_REPLY, ctypes.byref(size), None) \
                or not 0 < size.value <= MAX_REPLY:
            raise Unqualified('windows_metadata_unavailable')
        return result.raw[:size.value]


class WindowsMetadata:
    def __init__(self, observations):
        try:
            self.api = Win32()
        except (AttributeError, ImportError, OSError):
            raise Unqualified('windows_metadata_unavailable') from None
        self.observations, self.volumes, self.devices = observations, {}, {}

    def disks(self, fd):
        api = self.api
        guid = api.volume(fd)
        with api.open(guid) as volume:
            span = extent(api.query(volume, IOCTL_VOLUME_GET_VOLUME_DISK_EXTENTS))
            number = span[0]
            with api.open(r'\\.\PhysicalDrive' + str(number)) as drive:
                device = api.query(drive, IOCTL_STORAGE_GET_DEVICE_NUMBER)
                if len(device) != 12 or struct.unpack('<III', device) not in (
                        (7, number, 0), (7, number, 0xffffffff)):
                    raise Unqualified('device_metadata_invalid')
                properties = device_properties(api.query(drive, IOCTL_STORAGE_QUERY_PROPERTY, DEVICE_PROPERTY))
                disk = disk_id(api.query(drive, IOCTL_STORAGE_QUERY_PROPERTY, DEVICE_ID_PROPERTY))
                if api.query(drive, IOCTL_STORAGE_GET_DEVICE_NUMBER) != device:
                    raise Unqualified('kernel_metadata_changed')
            if extent(api.query(volume, IOCTL_VOLUME_GET_VOLUME_DISK_EXTENTS)) != span or api.volume(fd) != guid:
                raise Unqualified('kernel_metadata_changed')
        identity = properties, disk
        if self.volumes.setdefault(guid, span) != span or self.devices.setdefault(number, identity) != identity:
            raise Unqualified('kernel_metadata_changed')
        self.observations.append(('windows', fd, guid, span, properties, disk))
        return {disk}
