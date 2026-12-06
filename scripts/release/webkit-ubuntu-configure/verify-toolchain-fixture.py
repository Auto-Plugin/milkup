"""Check exact CJK code points and PDF annotation from a harness-only preflight."""
from pathlib import Path
import hashlib,json,math,subprocess,sys
from pypdf import PdfReader

EXPECTED = '签名验收：普通账户可复制中文'
URI = 'https://example.invalid/milkup-qa-fixture'

def check(file):
    assert file.is_file() and not file.is_symlink() and 1000 <= file.stat().st_size <= 1024*1024
    result=subprocess.run(['/usr/bin/pdftotext','-raw',str(file),'-'],timeout=8,
                          check=True,capture_output=True)
    assert result.stdout.decode('utf-8').strip('\r\n\f') == EXPECTED
    reader=PdfReader(file,strict=True)
    assert len(reader.pages)==1
    page=reader.pages[0]
    refs=page.get('/Annots') or []
    assert len(refs)==1
    a=refs[0].get_object()
    assert a['/Subtype']=='/Link' and a['/A']['/S']=='/URI' and a['/A']['/URI']==URI
    x0,y0,x1,y1=(float(v) for v in a['/Rect'])
    assert all(map(math.isfinite,[x0,y0,x1,y1])) and 0<x0<x1<float(page.mediabox.width)
    assert 0<y0<y1<float(page.mediabox.height)
    return {'passed':'GTK-Pango-Cairo-Poppler-pypdf-qa-control-only',
            'exactCjk':True,'annotationCount':1,'sha256':hashlib.sha256(file.read_bytes()).hexdigest(),
            'nativeWebKit':False,'productAcceptance':False}

if __name__=='__main__':
    assert len(sys.argv)==2
    print(json.dumps(check(Path(sys.argv[1]))))
