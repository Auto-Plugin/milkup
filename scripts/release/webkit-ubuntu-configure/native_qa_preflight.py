"""One native display/font/PDF infrastructure test; no WebKit build, install or release."""
from pathlib import Path, PurePosixPath
import json
import os
import re
import shlex
import sys

from isolated_configure import require, digest
from object_compile_probe import load_module

D = Path(__file__).resolve().parent
QA_SHA = '971aa91c132b9cc34a2f93e1b752f87dc6be710f119bb88be3408cb4a628bc42'
BASE_SHA = '0efaa1955d3383eb9c3dca71ab0c0857ab4a9c892647cf886aac675ed311143c'
SUITES = {'resolute','resolute-updates','resolute-security'}
COMPONENTS = {'main','universe'}
QA_ROOTS = {'xvfb','xauth','fonts-noto-cjk','poppler-utils','poppler-data','python3-pypdf'}

DISPLAY = r'''
from pathlib import Path
import os, secrets, stat, subprocess, time

assert os.getuid() > 0 and not any(os.environ.get(x) for x in (
    'DISPLAY','XAUTHORITY','LD_LIBRARY_PATH','LD_PRELOAD','WEBKIT_DISABLE_SANDBOX_THIS_IS_DANGEROUS'
))
socket_dir=Path('/tmp/.X11-unix')
socket_dir.mkdir(mode=0o1777)
socket_dir.chmod(0o1777)
socket=socket_dir/'X93'
assert not socket.exists()
runtime=Path('/tmp/milkup-private-runtime')
runtime.mkdir(mode=0o700)
authority=runtime/'Xauthority'
authority.touch(mode=0o600)
cookie=secrets.token_hex(16)
env=dict(os.environ,DISPLAY=':93',GDK_BACKEND='x11',XAUTHORITY=str(authority),
         XDG_RUNTIME_DIR=str(runtime))
subprocess.run(['/usr/bin/xauth','-q','-f',str(authority)],text=True,
               input='add :93 MIT-MAGIC-COOKIE-1 '+cookie+'\n',env=env,
               check=True,timeout=10,capture_output=True)
with Path('/work/xvfb.log').open('xb') as log:
    display=subprocess.Popen(['/usr/bin/Xvfb',':93','-auth',str(authority),'-screen','0',
                              '1024x768x24','-nolisten','tcp','-noreset'],
                             stdout=log,stderr=subprocess.STDOUT,env=env)
    finished=False
    try:
        until=time.monotonic()+18
        while time.monotonic()<until and display.poll() is None:
            if socket.exists() and stat.S_ISSOCK(socket.lstat().st_mode):
                break
            time.sleep(.15)
        else:
            print('owned Xvfb socket not ready: exit=' + str(display.poll()),flush=True)
            raise RuntimeError('owned Xvfb socket missing')
        # Real GTK connects using private cookie; the socket alone is not a pass.
        subprocess.run(['/work/gtk-pdf-qa','/work/gtk-pdf-qa.pdf'],
                        env=env,check=True,timeout=22)
        assert display.poll() is None
        finished=True
    finally:
        if display.poll() is None:
            display.terminate()
            try: display.wait(timeout=5)
            except subprocess.TimeoutExpired:
                display.kill(); display.wait(timeout=5)
        authority.unlink(missing_ok=True)
    assert finished and not socket.exists(), 'owned Xvfb failed to clean up socket'
'''


def qa_lock(file):
    require(digest(file) == QA_SHA,'Supplemental QA lock hash changed')
    doc = json.loads(file.read_text())
    require(doc['baseSdkSha256'] == BASE_SHA and set(doc['roots']) == QA_ROOTS
            and len(doc['packages']) == 16 and len(doc['edges']) == 63
            and doc['compressedBytes'] == 65439408,'Unexpected supplemental QA scope')
    result = []
    for row in doc['packages']:
        suite, component = row['suite'], row['component']
        p = PurePosixPath(row['Filename'])
        require(suite in SUITES and component in COMPONENTS
                and p.parts[:2] == ('pool',component) and '..' not in p.parts
                and re.fullmatch('[A-Za-z0-9+~._:-]+[.]deb',p.name)
                and row['Architecture'] in {'amd64','all'}
                and re.fullmatch('[a-f0-9]{64}',row['SHA256']),
                'Noncanonical supplemental archive identity')
        host='security.ubuntu.com' if suite=='resolute-security' else 'archive.ubuntu.com'
        result.append({'package':row['Package'],'version':row['Version'],
                       'architecture':row['Architecture'],'bytes':int(row['Size']),
                       'sha256':row['SHA256'],'file':p.name,'url':f'https://{host}/ubuntu/{p}',
                       'index':f'{host}_ubuntu_dists_{suite}_{component}_binary-amd64_Packages'})
    require(len({q['package'] for q in result}) == len({q['file'] for q in result}) == 16
            and sum(q['bytes'] for q in result)==65439408
            and all(0 < q['bytes'] <= 100*1024**2 for q in result),'Invalid QA archive set')
    return result


def run_control(m, ns, build, source, certificate):
    m.PHASE='isolated-gtk-font-pdf-control-only'
    require(certificate['sandboxEnabled'] is True and certificate['api']=='GTK3/API4.1',
            'Authentic expected configuration required')
    expected_files = ['usr/bin/Xvfb','usr/bin/xauth','usr/bin/pdftotext','usr/bin/pdfinfo',
                      'usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc',
                      'usr/lib/python3/dist-packages/pypdf/__init__.py']
    bindings={}
    for rel in expected_files:
        real=(ns.sdk/rel).resolve()
        require(real.is_relative_to(ns.sdk) and real.is_file(),'Missing authenticated QA input')
        bindings[rel]=digest(real)
    for fixture in ('gtk-pdf-toolchain-preflight.c','verify-toolchain-fixture.py'):
        (ns.execution/fixture).write_bytes((D/fixture).read_bytes())
    (ns.execution/'display-control.py').write_text(DISPLAY)
    pkg = ns.call(['/usr/bin/pkg-config','--cflags','--libs','gtk+-3.0','pangocairo','cairo-pdf'],
                  'qa-sdk-gtk-flags',20)
    flags=shlex.split(pkg)
    require(flags and all(re.fullmatch(r'[-A-Za-z0-9_+=./,]+',flag) for flag in flags),
            'Unexpected compiler flags from pkg-config')
    ns.call(['/usr/bin/clang-19','--sysroot=/','--gcc-toolchain=/usr','-Wall','-Wextra','-Werror',
             '/work/gtk-pdf-toolchain-preflight.c','-o','/work/gtk-pdf-qa',*flags],
            'qa-native-gtk-link',60)
    ns.call(['/usr/bin/python3','/work/display-control.py'],'qa-private-x11-control',90)
    proof=json.loads(ns.call(['/usr/bin/python3','/work/verify-toolchain-fixture.py',
                              '/work/gtk-pdf-qa.pdf'],'qa-pdf-reader-control',30))
    require(proof.get('exactCjk') is True and proof.get('annotationCount') == 1
            and proof.get('nativeWebKit') is False and proof.get('productAcceptance') is False
            and proof.get('sha256') == digest(ns.execution/'gtk-pdf-qa.pdf'),
            'Toolchain result not bound to exact generated fixture')
    m.emit(status='passed-isolated-native-qa-tools-control-only',toolFileHashes=bindings,
           control=proof, fullEngine=False, installed=False, nativeAcceptance=False, releaseReady=False)


def main(args):
    plan = qa_lock(D/'engine-qa-proposed-lock.json')
    if args == ['--lock-only']:
        print(json.dumps({'scope':'lock-only','packageCount':len(plan),'lockSha256':QA_SHA}))
        return
    require(len(args)==1,'Expected new work directory')
    entry=load_module('milk_native_qa_rebased',D/'run-rebased-sdk.py')
    entry.run(Path(args[0]),after_resource=run_control,qa_plan=plan,qa_plan_sha=QA_SHA)


if __name__=='__main__':
    main(sys.argv[1:])
