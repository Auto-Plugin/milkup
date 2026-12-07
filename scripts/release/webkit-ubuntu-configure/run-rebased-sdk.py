"""One configure-only attempt with the authenticated Ubuntu 26.04 SDK rebase."""
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path, PurePosixPath
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tarfile
from urllib.parse import unquote, urlparse
from urllib.request import build_opener, HTTPRedirectHandler

import run as m
from isolated_configure import run_pipeline

SNAPSHOT = 'https://snapshot.ubuntu.com/ubuntu/20261206T050000Z/'
DEBIAN = 'https://deb.debian.org/debian-security/'
KEYS = 'https://ftp-master.debian.org/keys/'
UBUNTU_KEY = 'F6ECB3762474EDA9D21B7022871920D1991BC93C'
SECURITY_KEYS = {
    'archive-key-12-security.asc': '05AB90340C0C5E797F44A8C8254CF3B5AEC0A8F0',
    'archive-key-13-security.asc': '5E04A1E3223A19A20706E20F9904613D4CCE68C6',
}
RELEASES = {
    'resolute': ('archive.ubuntu.com', '45f95ce276cdba3e41870516a130e03c58b8b7a79e9546b0efe9e526d255740c'),
    'resolute-updates': ('archive.ubuntu.com', '7a1295832343234250b0749e2b4a8436d5ac5d1687a788cca3da15f1cb7a4557'),
    'resolute-security': ('security.ubuntu.com', 'd5888f6dc570291bb5fa648eaf175da963dfda906c8f545deccbc211f098efbb'),
}
LOCK_SHA = '0efaa1955d3383eb9c3dca71ab0c0857ab4a9c892647cf886aac675ed311143c'
PLAN = m.D / 'rebased-sdk-20261206.json'


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise RuntimeError('Archive redirects are not admitted: ' + str(code))


def get(url, name, cap, digest=None, exact=None):
    assert url.startswith((SNAPSHOT, DEBIAN, KEYS))
    assert 0 < cap <= 200 * 1024**2
    file = m.WORK / name
    for attempt in range(3):
        m.room()
        try:
            with build_opener(NoRedirect).open(url, timeout=28) as reply, file.open('wb') as dest:
                assert reply.url == url
                h = hashlib.sha256()
                n = 0
                while data := reply.read(1024**2):
                    m.room()
                    n += len(data)
                    assert n <= cap, 'Archive response exceeded byte bound'
                    h.update(data)
                    dest.write(data)
            assert n > 0 and (exact is None or n == exact)
            assert digest is None or h.hexdigest() == digest, 'Archive hash mismatch: ' + url
            return file
        except OSError:
            if attempt == 2:
                raise


def indexed(url, name, record):
    return get(url, name, record['bytes'], record['sha256'], record['bytes'])


def verified_inrelease(file, anchors, label):
    gpg = ['/usr/bin/gpg', '--batch', '--no-options', '--homedir', m.WORK / 'gnupg']
    rings = []
    for i, (key, fp) in enumerate(anchors.items()):
        rows = m.run([*gpg, '--show-keys', '--with-colons', key], f'{label}-key-{i}', 30)
        pubs = []
        primary = False
        for line in rows.splitlines():
            fields = line.split(':')
            if fields[0] in ('pub', 'sub'):
                primary = fields[0] == 'pub'
            elif fields[0] == 'fpr' and primary:
                pubs.append(fields[9])
                primary = False
        assert pubs == [fp], 'Unexpected archive trust anchor'
        ring = m.WORK / f'{label}-key-{i}.gpg'
        m.run([*gpg, '--output', ring, '--dearmor', key], f'{label}-dearmor-{i}', 30)
        rings.extend(['--keyring', ring])
    status = m.run([*gpg, '--no-default-keyring', *rings, '--status-fd', '1', '--verify', file],
                   f'{label}-signature', 30)
    rows = [s.split()[1:] for s in status.splitlines() if s.startswith('[GNUPG:] ')]
    assert not any(row and row[0] in m.BAD for row in rows)
    assert {row[-1] for row in rows if row[0] == 'VALIDSIG'} == set(anchors.values())
    body = file.read_text().split('\n\n', 1)[1].split('-----BEGIN PGP SIGNATURE-----', 1)[0]
    return m.fields('\n'.join(x[2:] if x.startswith('- ') else x for x in body.splitlines()).strip())


def lock():
    assert m.sha(PLAN) == LOCK_SHA
    plan = json.loads(PLAN.read_text(encoding='utf-8'))['packages']
    assert len(plan) == len({q['package'] for q in plan}) == len({q['file'] for q in plan}) == 839
    assert sum(q['bytes'] for q in plan) == 655385220
    for q in plan:
        u = urlparse(q['url'])
        p = PurePosixPath(unquote(u.path))
        assert u.scheme == 'https' and u.netloc in {'archive.ubuntu.com', 'security.ubuntu.com'}
        assert not u.params and not u.query and not u.fragment
        assert p.parts[:3] == ('/', 'ubuntu', 'pool') and '..' not in p.parts and p.name == q['file']
        assert re.fullmatch('[A-Za-z0-9+~._:-]+[.]deb', q['file'])
        assert re.fullmatch('[a-f0-9]{64}', q['sha256']) and 0 < q['bytes'] <= 200 * 1024**2
    return plan


def sdk_inputs(plan, *, extra_plan_sha=None):
    seen = set()
    for suite, (host, release_sha) in RELEASES.items():
        base = f'{SNAPSHOT}dists/{suite}/'
        meta = get(base+'InRelease', suite+'.InRelease', 256*1024, release_sha)
        r = verified_inrelease(meta, {m.D/'ubuntu-archive.asc': UBUNTU_KEY}, suite)
        assert (r['Origin'], r['Suite'], r['Codename']) == ('Ubuntu', suite, 'resolute')
        m.dates(r, suite != 'resolute')
        table = m.table(r['SHA256'])
        for component in ('main', 'universe'):
            index = f'{host}_ubuntu_dists_{suite}_{component}_binary-amd64_Packages'
            wanted = {p['package']:p for p in plan if p['index'] == index}
            raw = f'{component}/binary-amd64/Packages'
            ref = table[raw+'.xz']
            xz = indexed(base+raw.rsplit('/', 1)[0]+'/by-hash/SHA256/'+ref['sha256'],
                         suite+'-'+component+'.xz', ref)
            for row in m.index_records(xz, table[raw]):
                q = wanted.get(row.get('Package'))
                if not q or row.get('Version') != q['version']:
                    continue
                assert (row['Architecture'], int(row['Size']), row['SHA256'], row['Filename']) == (
                    q['architecture'], q['bytes'], q['sha256'], unquote(urlparse(q['url']).path)[8:])
                assert q['package'] not in seen
                seen.add(q['package'])
    assert seen == {q['package'] for q in plan}, 'Index identities do not cover the SDK lock'
    m.emit(verifiedSdkPackages=len(seen), sdkRebased=True, planSha256=LOCK_SHA,
           supplementalQaPlanSha256=extra_plan_sha)


def webkit_input():
    anchors = {get(KEYS+name, name, 64*1024):fpr for name,fpr in SECURITY_KEYS.items()}
    base = DEBIAN+'dists/trixie-security/'
    # Debian security is rolling: require two signatures plus freshness, not a pinned stale date.
    meta = get(base+'InRelease', 'trixie-security.InRelease', 256*1024)
    r = verified_inrelease(meta, anchors, 'debian-security')
    assert (r['Origin'], r['Suite'], r['Codename']) == ('Debian', 'stable-security', 'trixie-security')
    m.dates(r)
    table = m.table(r['SHA256'])
    ref = table['main/source/Sources.xz']
    xz = indexed(base+'main/source/by-hash/SHA256/'+ref['sha256'], 'trixie-sources.xz', ref)
    selected = [r for r in m.index_records(xz, table['main/source/Sources'])
                if r.get('Package') == 'webkit2gtk' and r.get('Version') == '2.54.3-1~deb13u1']
    assert len(selected) == 1 and selected[0]['Directory'] == 'pool/updates/main/w/webkit2gtk'
    name = 'webkit2gtk_2.54.3.orig.tar.xz'
    entry = m.table(selected[0]['Checksums-Sha256'])[name]
    assert entry == {'sha256':m.SOURCE,'bytes':50038244}
    m.emit(sourceProvenance='Debian security InRelease/Sources/exact orig', sourceSha256=m.SOURCE)
    return DEBIAN+selected[0]['Directory']+'/'+name, entry


def run(work, after_resource=None, *, qa_plan=None, qa_plan_sha=None, private_runtime_rpath=False):
    assert os.geteuid() != 0 and os.uname().machine == 'x86_64'
    osr = dict(s.split('=', 1) for s in Path('/etc/os-release').read_text().splitlines() if '=' in s)
    assert osr['ID'].strip('"') == 'ubuntu' and osr['VERSION_ID'].strip('"') == '26.04'
    assert work.is_absolute() and not work.exists()
    work.mkdir(mode=0o700)
    m.WORK = work
    m.ENV = {'PATH':'/usr/local/bin:/usr/bin:/bin','LANG':'C.UTF-8',
             'HOME':str(work/'home'),'TMPDIR':str(work/'tmp')}
    for sub in ('home','tmp','gnupg','packages','sdk','source'):
        (work/sub).mkdir(mode=0o700)
    assert shutil.disk_usage(work).free >= 24*1024**3
    assert int(re.search(r'MemAvailable:\s+(\d+)', Path('/proc/meminfo').read_text()[0:20000]).group(1))*1024 >= 8*1024**3
    m.PHASE = 'host-namespace-admission'
    m.run(['/usr/bin/bwrap','--unshare-user','--unshare-pid','--unshare-net','--ro-bind','/','/','--','/usr/bin/true'],
          'stock-ordinary-user-namespace', 15)
    m.PHASE = 'authenticated-inputs'
    plan = lock()
    if qa_plan is not None:
        assert isinstance(qa_plan, list) and len(qa_plan) == 16
        assert isinstance(qa_plan_sha, str) and re.fullmatch('[a-f0-9]{64}', qa_plan_sha)
        assert not {q['package'] for q in plan} & {q['package'] for q in qa_plan}
        plan = [*plan, *qa_plan]
    else:
        assert qa_plan_sha is None
    sdk_inputs(plan, extra_plan_sha=qa_plan_sha)
    source_url, source_entry = webkit_input()
    assert m.sha(m.D/'normal-path-2.54.3.patch') == m.PATCH
    m.PHASE = 'sdk-download'
    def fetch(q):
        return indexed(SNAPSHOT+urlparse(q['url']).path[8:], 'packages/'+q['file'], q)
    with ThreadPoolExecutor(max_workers=4) as pool:
        list(pool.map(fetch, plan))
    m.PHASE = 'sdk-extraction'
    total = 0
    sdk = work/'sdk'
    for i,q in enumerate(plan, 1):
        archive = work/'packages'/q['file']
        meta = m.fields(m.run(['dpkg-deb','-f',archive,'Package','Version','Architecture'], 'package-metadata', 30))
        assert (meta['Package'], meta['Version'], meta['Architecture']) == (q['package'],q['version'],q['architecture'])
        proc = subprocess.Popen(['dpkg-deb','--fsys-tarfile',str(archive)], stdout=subprocess.PIPE, env=m.ENV)
        try:
            with tarfile.open(fileobj=proc.stdout, mode='r|') as tar:
                n,_,_ = m.unpack(tar, sdk, 5*1024**3-total)
            assert proc.wait(timeout=30) == 0
        finally:
            if proc.poll() is None:
                proc.kill()
                proc.wait(timeout=5)
        total += n
        if i%100 == 0:
            m.emit(extracted=i, regularBytes=total, maintainerScripts=False)
    m.emit(extracted=len(plan), regularBytes=total, maintainerScripts=False)
    m.PHASE = 'source-and-patch'
    archive = indexed(source_url, 'source.tar.xz', source_entry)
    with tarfile.open(archive, 'r:xz') as tar:
        m.unpack(tar, work/'source', 2*1024**3)
    source = work/'source/webkitgtk-2.54.3'
    m.run(['patch','--batch','--fuzz=0','-p1','-i',m.D/'normal-path-2.54.3.patch'], 'apply-reviewed-patch', 60, cwd=source)
    for name,digest in json.loads((m.D/'patched-files.json').read_text()).items():
        assert m.sha(source/name) == digest, name
    assert (sdk/'lib').is_symlink() and (sdk/'lib').resolve() == (sdk/'usr/lib').resolve()
    assert (sdk/'usr/include').is_dir() and not (sdk/'include').exists()
    (sdk/'include').symlink_to('usr/include')
    m.PHASE = 'sdk-isolated-entry'
    run_pipeline(m, sdk, source, after_resource=after_resource,
                 private_runtime_rpath=private_runtime_rpath)


if __name__ == '__main__':
    try:
        assert len(sys.argv) == 2
        if sys.argv[1] == '--lock-only':
            print(json.dumps({'locked':len(lock()),'sha256':LOCK_SHA,'configure':False}))
        else:
            run(Path(sys.argv[1]))
    except Exception as e:
        m.emit(status='failed', errorType=type(e).__name__, error=str(e)[:1500], fullEngine=False,
               installed=False, releaseReady=False)
        raise
