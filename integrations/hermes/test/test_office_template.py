import io
import json
import os
import subprocess
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch
from zipfile import ZipFile

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import office_template as tpl


class OfficeTemplate(unittest.TestCase):
    def setUp(self):
        base = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        self.home = base/'profile'
        self.backup = base/'original.docx'
        root = self.home/'environments/documents'
        gen = 'gen-' + 'b' * 32
        self.path = root/gen/'venv/lib/python3.12/site-packages/docx/templates/default.docx'
        self.path.parent.mkdir(parents=True)
        self.active = root/'active.json'
        self.active.write_text(json.dumps(dict(generation=gen, requirements=['python-docx==1.2.0'])))
        with ZipFile(self.path, 'w') as z:
            for name in tpl.PARTS:
                z.writestr(name, '<w:styles></w:styles>')
            z.writestr('word/document.xml', 'untouched')
        self.stock = self.path.read_bytes()
        self.enterContext(patch.object(tpl, 'STOCK', tpl.digest(self.stock)))

    def test_cache_is_not_modified_and_restore_is_exact(self):
        other = self.backup.parent/'cached.docx'
        os.link(self.path, other)
        digest = tpl.inspect(self.home, self.backup)[0]['digest']
        with self.assertRaises(ValueError):
            tpl.publish(self.home, self.backup, 'not reviewed')
        self.assertFalse(self.backup.exists())
        for _ in range(2):
            state = tpl.publish(self.home, self.backup, digest)
            self.assertEqual(state['state'], 'installed')
            self.assertEqual(other.read_bytes(), self.stock)
            with ZipFile(self.path) as z:
                for name in tpl.PARTS:
                    self.assertEqual(z.read(name).count(tpl.STYLE), 1)
                self.assertEqual(z.read('word/document.xml'), b'untouched')
        tpl.publish(self.home, self.backup, digest, restore=True)
        self.assertEqual(self.path.read_bytes(), self.stock)
        self.assertEqual(self.backup.read_bytes(), self.stock)

    def test_refuse_shared_environment_custom_edit_and_symlinks(self):
        selection = json.loads(self.active.read_bytes())
        self.active.write_text(json.dumps(dict(selection, pool='/external')))
        with self.assertRaises(ValueError):
            tpl.locate(self.home)
        self.active.write_text(json.dumps(selection))
        digest = tpl.inspect(self.home, self.backup)[0]['digest']
        tpl.publish(self.home, self.backup, digest)
        self.path.write_bytes(b'new owner edit')
        with self.assertRaises(ValueError):
            tpl.publish(self.home, self.backup, digest, restore=True)
        self.assertEqual(self.path.read_bytes(), b'new owner edit')
        self.path.unlink()
        self.path.symlink_to(self.backup)
        with self.assertRaises(ValueError):
            tpl.locate(self.home)


@unittest.skipUnless(os.environ.get('HERMES_OFFICE_STOCK_TEMPLATE'),
                     'Provide the original documents template for a real LibreOffice conversion')
class ExportLinks(unittest.TestCase):
    def test_pdf_keeps_web_link_and_table_reference(self):
        from docx import Document
        from docx.oxml import parse_xml
        from docx.oxml.ns import nsdecls
        from docx.opc.constants import RELATIONSHIP_TYPE
        from pypdf import PdfReader

        work = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        stock = Path(os.environ['HERMES_OFFICE_STOCK_TEMPLATE']).read_bytes()
        doc = Document(io.BytesIO(tpl.add_style(stock)))
        self.assertEqual(doc.styles['Hyperlink'].style_id, 'Hyperlink')
        url = 'https://example.org/report'
        rel = doc.part.relate_to(url, RELATIONSHIP_TYPE.HYPERLINK, is_external=True)

        def link(paragraph, attr, text):
            paragraph._p.append(parse_xml(
                f'<w:hyperlink {nsdecls("w", "r")} {attr}><w:r>'
                '<w:rPr><w:rStyle w:val="Hyperlink"/></w:rPr>'
                f'<w:t>{text}</w:t></w:r></w:hyperlink>'))

        cell = doc.add_table(rows=1, cols=1).cell(0, 0)
        link(cell.paragraphs[0], 'w:anchor="ref1"', '[1]')
        source = doc.add_paragraph()
        source._p.append(parse_xml(f'<w:bookmarkStart {nsdecls("w")} w:id="1" w:name="ref1"/>'))
        link(source, f'r:id="{rel}"', 'Source')
        source._p.append(parse_xml(f'<w:bookmarkEnd {nsdecls("w")} w:id="1"/>'))
        doc.save(work/'links.docx')
        subprocess.run(['libreoffice', f'-env:UserInstallation={(work/"office").as_uri()}',
                        '--headless', '--convert-to', 'pdf', '--outdir', str(work), 'links.docx'],
                       check=True, cwd=work, timeout=45, capture_output=True)
        pdf = PdfReader(io.BytesIO((work/'links.pdf').read_bytes()))
        links = [a.get_object() for page in pdf.pages for a in page.get('/Annots', [])
                 if a.get_object().get('/Subtype') == '/Link']
        self.assertIn(url, [a.get('/A', {}).get('/URI') for a in links])
        self.assertTrue(any('/Dest' in a or a.get('/A', {}).get('/S') == '/GoTo' for a in links))
