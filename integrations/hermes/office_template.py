"""Prepare the Hyperlink style for the private Hermes documents environment.

Both the dashboard and the installed Office skill call docx.Document() without
an explicit template. Work on that data file only, never on the shared wheel,
the Hermes source checkout or the Python interpreter.
"""
import argparse
import hashlib
import io
import json
import os
from pathlib import Path
import re
import stat
import tempfile
from zipfile import ZipFile

# python-docx 1.2.0. A changed template needs review, even on the same version.
STOCK = '2094b5bddffe9cf973d61fe03388413804f034160718494a65db7e98da40d35d'
STYLE = (b'<w:style w:type="character" w:styleId="Hyperlink"><w:name w:val="Hyperlink"/>'
         b'<w:basedOn w:val="DefaultParagraphFont"/><w:rPr><w:color w:val="185B91"/>'
         b'<w:u w:val="single"/></w:rPr></w:style>')
PARTS = {'word/styles.xml', 'word/stylesWithEffects.xml'}


def digest(data):
    return hashlib.sha256(data).hexdigest()


def add_style(original):
    if digest(original) != STOCK:
        raise ValueError('Inspect the new or customized template before updating')
    target = io.BytesIO()
    with ZipFile(io.BytesIO(original)) as src, ZipFile(target, 'w') as out:
        if not PARTS.issubset(src.namelist()):
            raise ValueError('Missing Word styles')
        for name in src.namelist():
            data = src.read(name)
            if name in PARTS:
                if data.count(b'</w:styles>') != 1 or b'Hyperlink' in data:
                    raise ValueError('Unexpected Word style definition')
                data = data.replace(b'</w:styles>', STYLE + b'</w:styles>')
            out.writestr(src.getinfo(name), data)
    return target.getvalue()


def locate(home):
    root = home/'environments'/'documents'
    active = root/'active.json'
    if not home.is_absolute() or active.resolve(strict=True) != active:
        raise ValueError('Use the canonical private profile directory')
    selected = json.loads(active.read_bytes())
    gen = selected['generation']
    if (selected.get('pool') is not None or not re.fullmatch('gen-[a-f0-9]{32}', gen)
            or 'python-docx==1.2.0' not in selected['requirements']):
        raise ValueError('Require a private pinned documents environment')
    files = list((root/gen/'venv'/'lib').glob('python3.*/site-packages/docx/templates/default.docx'))
    if len(files) != 1 or files[0].resolve(strict=True) != files[0] or not files[0].is_file():
        raise ValueError('Ambiguous or linked template path')
    return files[0]


def read(path):
    if path.stat().st_size > 1024 * 1024:
        raise ValueError('Unexpected template size')
    return path.read_bytes()


def inspect(home, backup):
    path = locate(home)
    if (not backup.is_absolute() or backup.resolve() != backup or backup.is_relative_to(home)
            or not backup.parent.is_dir() or backup.parent.stat().st_mode & 0o077):
        raise ValueError('Use a private backup directory outside the profile')
    current = read(path)
    original = read(backup) if backup.exists() else current
    updated = add_style(original)
    if current not in (original, updated):
        raise ValueError('Local template drift')
    plan = dict(path=str(path), original=digest(original), updated=digest(updated))
    plan['digest'] = digest(json.dumps(plan, sort_keys=True).encode())
    plan['state'] = 'stock' if current == original else 'installed'
    return plan, original, updated


def publish(home, backup, expected, restore=False):
    plan, original, updated = inspect(home, backup)
    if plan['digest'] != expected:
        raise ValueError('Review the exact plan first')
    path = Path(plan['path'])
    target = 'stock' if restore else 'installed'
    if target == plan['state']:
        return plan
    if not backup.exists():
        with backup.open('xb') as stream:
            stream.write(original)
            stream.flush()
            os.fsync(stream.fileno())
    if read(backup) != original:
        raise ValueError('Original template backup mismatch')
    # uv can hard-link the original to its cache. Replace the directory entry
    # atomically so that other installations and the cache keep their bytes.
    fd, tmp = tempfile.mkstemp(dir=path.parent)
    try:
        with os.fdopen(fd, 'wb') as stream:
            os.fchmod(fd, stat.S_IMODE(path.stat().st_mode))
            stream.write(original if restore else updated)
            stream.flush()
            os.fsync(stream.fileno())
        if inspect(home, backup)[0] != plan:
            raise ValueError('Template changed during publication')
        os.replace(tmp, path)
        folder = os.open(path.parent, os.O_DIRECTORY | os.O_RDONLY)
        try:
            os.fsync(folder)
        finally:
            os.close(folder)
    finally:
        Path(tmp).unlink(missing_ok=True)
    result = inspect(home, backup)[0]
    if result['state'] != target or result['digest'] != expected:
        raise RuntimeError('Reconcile the selected environment before retrying')
    return result


if __name__ == '__main__':
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('home', type=Path)
    parser.add_argument('backup', type=Path)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument('--apply-reviewed-digest')
    mode.add_argument('--restore-reviewed-digest')
    args = parser.parse_args()
    expected = args.apply_reviewed_digest or args.restore_reviewed_digest
    result = (publish(args.home, args.backup, expected, bool(args.restore_reviewed_digest))
              if expected else inspect(args.home, args.backup)[0])
    print(json.dumps(result))
