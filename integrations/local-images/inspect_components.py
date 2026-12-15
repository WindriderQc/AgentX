"""Read a local image-worker inventory without importing ComfyUI or loading tensors.

Supply the private component manifest as JSON on stdin. Relative component
paths start at ROOT/models. Installed symlinks are trusted on the worker.
Only --hash streams tensor payload bytes. Header checks alone cannot prove
model identity, runtime support or quality.
"""

import argparse
import ast
from contextlib import contextmanager
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import sys


# Format and dtype widths: huggingface/safetensors, safetensors/src/tensor.rs.
MAX_HEADER = 100_000_000
MAX_BITS = (1 << 64) - 1
BITS = {
    'F4': 4, 'F6_E2M3': 6, 'F6_E3M2': 6,
    'BOOL': 8, 'U8': 8, 'I8': 8, 'F8_E5M2': 8, 'F8_E4M3': 8, 'F8_E8M0': 8,
    'F8_E4M3FNUZ': 8, 'F8_E5M2FNUZ': 8,
    'I16': 16, 'U16': 16, 'F16': 16, 'BF16': 16,
    'I32': 32, 'U32': 32, 'F32': 32,
    'I64': 64, 'U64': 64, 'F64': 64, 'C64': 64,
}
COMPONENT = re.compile(r'(diffusion_models|text_encoders|vae)/[A-Za-z0-9_][A-Za-z0-9_.-]*\.safetensors')
MAX_MANIFEST = 1 << 20


def unique_keys(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError('duplicate-key')
        result[key] = value
    return result


def invalid_constant(_):
    raise ValueError('invalid-number')


def parse(data):
    return json.loads(data.decode('utf-8'), object_pairs_hook=unique_keys, parse_constant=invalid_constant)


def components_from(data):
    if len(data) > MAX_MANIFEST:
        raise ValueError('manifest-size')
    manifest = parse(data)
    components = manifest.get('components') if isinstance(manifest, dict) else None
    if not isinstance(components, dict) or not 1 <= len(components) <= 128:
        raise ValueError('components')
    for alias, spec in components.items():
        if (not re.fullmatch(r'[A-Za-z0-9_][A-Za-z0-9_.-]{0,79}', alias)
                or not isinstance(spec, dict)
                or not isinstance(spec.get('file'), str) or not COMPONENT.fullmatch(spec['file'])
                or type(spec.get('bytes')) is not int or not 0 < spec['bytes'] <= (1 << 53) - 1
                or not isinstance(spec.get('sha256'), str) or not re.fullmatch('[A-Fa-f0-9]{64}', spec['sha256'])):
            raise ValueError('component-spec')
    return components


def stamp(info):
    return info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns


@contextmanager
def stable_file(path):
    # Avoid blocking on a named pipe even if an installed symlink now points at one.
    def opener(name, flags):
        return os.open(name, flags | getattr(os, 'O_NONBLOCK', 0))

    with open(path, 'rb', buffering=0, opener=opener) as stream:
        original = os.fstat(stream.fileno())
        if not stat.S_ISREG(original.st_mode):
            raise ValueError('not-regular')
        yield stream, original.st_size
        if stamp(original) != stamp(os.fstat(stream.fileno())) or stamp(original) != stamp(path.stat()):
            raise ValueError('changed')


def read_small(path, limit):
    with stable_file(path) as (stream, size):
        if size > limit:
            raise ValueError('too-large')
        data = stream.read(size)
        if len(data) != size:
            raise ValueError('incomplete')
    return data


def runtime_version(root):
    try:
        source = read_small(root / 'comfyui_version.py', 65536).decode('utf-8')
        values = [node.value for node in ast.parse(source).body if isinstance(node, ast.Assign)
                  and any(isinstance(t, ast.Name) and t.id == '__version__' for t in node.targets)]
        if len(values) == 1 and isinstance(values[0], ast.Constant):
            value = values[0].value
            if isinstance(value, str) and re.fullmatch(r'[0-9]+\.[0-9]+\.[0-9]+', value):
                return value
    except (OSError, ValueError, SyntaxError, RecursionError):
        pass
    return None


def schema_digest(path):
    try:
        data = read_small(path, 32 << 20)
        if isinstance(parse(data), dict):
            return hashlib.sha256(data).hexdigest()
    except (OSError, ValueError, RecursionError):
        pass
    return None


def tensor_layout(info):
    if not isinstance(info, dict):
        raise ValueError('tensor')
    dtype, shape, offsets = info.get('dtype'), info.get('shape'), info.get('data_offsets')
    if not isinstance(dtype, str) or dtype not in BITS or not isinstance(shape, list):
        raise ValueError('description')
    if (not isinstance(offsets, list) or len(offsets) != 2
            or any(type(n) is not int or n < 0 for n in offsets)):
        raise ValueError('offsets')
    bits = BITS[dtype]
    for dimension in shape:
        if type(dimension) is not int or dimension < 0 or dimension > MAX_BITS // bits:
            raise ValueError('dimension')
        bits *= dimension or 1
    if 0 in shape:
        bits = 0
    if bits != 8 * (offsets[1] - offsets[0]):
        raise ValueError('length')
    return offsets[0], offsets[1], dtype


def header_info(stream, size):
    prefix = stream.read(8)
    length = int.from_bytes(prefix, 'little')
    if len(prefix) != 8 or not 2 <= length <= min(MAX_HEADER, size - 8):
        raise ValueError('length')
    header = stream.read(length)
    if len(header) != length or not header.startswith(b'{'):
        raise ValueError('header')
    tensors = parse(header)
    metadata = tensors.pop('__metadata__', {})
    if not isinstance(metadata, dict) or not all(isinstance(v, str) for v in metadata.values()) or not tensors:
        raise ValueError('metadata')
    cursor = 0
    dtypes = set()
    for start, end, dtype in sorted(tensor_layout(tensor) for tensor in tensors.values()):
        if start != cursor:
            raise ValueError('coverage')
        cursor = end
        dtypes.add(dtype)
    if cursor != size - 8 - length:
        raise ValueError('coverage')
    return sorted(dtypes), len(tensors)


def stream_digest(stream, size):
    stream.seek(0)
    digest = hashlib.sha256()
    remaining = size
    while remaining:
        chunk = stream.read(min(4 << 20, remaining))
        if not chunk:
            raise ValueError('incomplete')
        digest.update(chunk)
        remaining -= len(chunk)
    return digest.hexdigest()


def inspect_component(root, spec, full_hash):
    result = {'file': spec['file'], 'bytes': None, 'sha256': None, 'status': 'invalid', 'dtypes': []}
    reason = 'unreadable'
    try:
        with stable_file(root / 'models' / spec['file']) as (stream, size):
            result['bytes'] = size
            reason = 'invalid-header'
            dtypes, count = header_info(stream, size)
            reason = 'unstable-file'
            digest = stream_digest(stream, size) if full_hash else None
        result.update(dtypes=dtypes, tensorCount=count, sha256=digest)
        if size != spec['bytes']:
            result['reason'] = 'size-mismatch'
        elif full_hash and digest != spec['sha256'].lower():
            result['reason'] = 'hash-mismatch'
        else:
            result['status'] = 'verified' if full_hash else 'header-only'
    except FileNotFoundError:
        if result['bytes'] is None:
            result['status'] = 'missing'
        else:
            result['reason'] = 'unstable-file'
    except (OSError, ValueError, RecursionError):
        result['reason'] = reason
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--root', required=True, type=Path)
    parser.add_argument('--object-info', required=True, type=Path)
    parser.add_argument('--hash', action='store_true', help='Stream full SHA-256 for each structurally valid file')
    args = parser.parse_args()
    if not args.root.is_dir():
        parser.error('expected a ComfyUI directory')
    try:
        components = components_from(sys.stdin.buffer.read(MAX_MANIFEST + 1))
    except (ValueError, OSError, RecursionError):
        parser.error('invalid component manifest')
    report = {'schema': 'agentx.image-inventory.v1', 'runtimeVersion': runtime_version(args.root),
              'objectInfoSha256': schema_digest(args.object_info),
              'components': {alias: inspect_component(args.root, spec, args.hash) for alias, spec in components.items()}}
    print(json.dumps(report, sort_keys=True))


if __name__ == '__main__':
    main()
