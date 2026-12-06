"""Install an already reviewed exact offline package transaction inside an isolated test guest only."""
from pathlib import Path
import hashlib,json,os,re,shlex,subprocess,tempfile
from urllib.parse import unquote,urlsplit
from offline_apt_transaction import admit_apt_transaction

MEDIA=Path('/mnt/milkqa-seed')
PKG=MEDIA/'verified-archives'
BASE_EXPECTED_STATUS='76de9a7752110c088677fbb78c29eafc4b9523ec2cb60a52fd28da37d7de24aa'
FIELDS={'Package','Status','Architecture','Multi-Arch','Version','Source','Essential','Protected',
        'Priority','Pre-Depends','Depends','Recommends','Suggests','Conflicts','Breaks','Replaces','Provides'}

def sha(p):
    with p.open('rb') as f:
        return hashlib.file_digest(f,'sha256').hexdigest()

def package_state():
    rows=[]; versions={}
    for para in Path('/var/lib/dpkg/status').read_text().strip().split('\n\n'):
        d={}; active=None
        for line in para.splitlines():
            if line.startswith((' ','\t')):
                if active in FIELDS: d[active]+='\n'+line
            else:
                k,_,v=line.partition(': ')
                active=k
                if k in FIELDS: d[k]=v
        assert d.get('Package') and d.get('Status')=='install ok installed' and d.get('Version') and d.get('Architecture')
        rows.append('\n'.join(k+': '+v for k,v in d.items()))
        versions[d['Package']]=versions[d['Package']+':'+d['Architecture']]=d['Version']
    raw=('\n\n'.join(rows)+'\n').encode()
    return hashlib.sha256(raw).hexdigest(),versions

def compare(a,b):
    if subprocess.run(['/usr/bin/dpkg','--compare-versions',a,'lt',b]).returncode==0:return -1
    if subprocess.run(['/usr/bin/dpkg','--compare-versions',a,'gt',b]).returncode==0:return 1
    assert subprocess.run(['/usr/bin/dpkg','--compare-versions',a,'eq',b]).returncode==0
    return 0

def prove_file_acquisition(stdout,rows,expected_names,archive_dir=PKG):
    by_file={r['file']:r for r in rows}
    observed=set()
    for line in stdout.splitlines():
        if not line.startswith("'"):
            continue
        uri,cache_name,size,*rest=shlex.split(line)
        src=urlsplit(uri)
        q=Path(unquote(src.path))
        assert src.scheme=='file' and not any((src.netloc,src.fragment,src.query))
        assert q.parent==archive_dir and q.name in by_file and q.name not in observed
        assert Path(cache_name).name==cache_name and cache_name.endswith('.deb')
        assert int(size)==by_file[q.name]['bytes']
        assert not rest
        observed.add(q.name)
    assert observed==expected_names, sorted(observed^expected_names)
    return len(observed)

def main():
    assert os.geteuid()==0
    assert sorted(x.name for x in Path('/sys/class/net').iterdir())==['lo']
    assert Path('/sys/class/dmi/id/sys_vendor').read_text().strip()=='QEMU'
    assert 'Q35' in Path('/sys/class/dmi/id/product_name').read_text()
    assert 'ID=ubuntu' in Path('/etc/os-release').read_text()
    mounts=[line.split()[3].split(',') for line in Path('/proc/mounts').read_text().splitlines()
            if line.split()[1]==str(MEDIA)]
    assert len(mounts)==1 and {'ro','nodev','nosuid','noexec'}<=set(mounts[0])
    initial,current=package_state()
    plan=MEDIA/'approved-apt-resolved.json'
    assert re.fullmatch('[a-f0-9]{64}',os.environ.get('MILKUP_APPROVED_PLAN_SHA',''))
    assert sha(plan)==os.environ['MILKUP_APPROVED_PLAN_SHA']
    desired=json.loads(plan.read_text())
    assert desired['scope']=='verified-guest-snapshot-apt-simulation-only' and desired['changedGuest'] is False
    assert desired['stockGuestStatusSha']==initial==BASE_EXPECTED_STATUS,'Incorrect guest base package state'
    rows=desired['packages']
    assert len(rows)==243 and len({o['file'] for o in rows})==243
    assert {o['file'] for o in rows}=={x.name for x in PKG.iterdir()}
    options={}
    for o in rows:
        assert re.fullmatch(r'[a-z0-9][a-z0-9.+-]*',o['package'])
        assert re.fullmatch(r'[A-Za-z0-9+~._:-]+[.]deb',o['file'])
        assert 0<o['bytes']<=200*1024**2 and re.fullmatch('[a-f0-9]{64}',o['sha256'])
        q=PKG/o['file']
        assert q.is_file() and not q.is_symlink() and q.resolve()==q
        assert q.stat().st_size==o['bytes'] and sha(q)==o['sha256']
        package=subprocess.check_output(['/usr/bin/dpkg-deb','--show','--showformat=${Package}\t${Version}\t${Architecture}\n',str(q)],text=True).strip().split('\t')
        assert package==[o['package'],o['version'],o['architecture']],(o['package'],package)
        options[o['package']]=o
    env={'PATH':'/usr/sbin:/usr/bin:/sbin:/bin','LC_ALL':'C','DEBIAN_FRONTEND':'noninteractive'}
    argv=[str(PKG/o['file']) for o in rows]
    accepted={p:o['version'] for p,o in options.items()}|{p+':'+o['architecture']:o['version'] for p,o in options.items()}
    def invoke(command,timeout):
        result=subprocess.run(command,capture_output=True,text=True,timeout=timeout,env=env)
        if result.returncode:
            print('MILKUP_GUEST_APT_FAILURE '+json.dumps({'exit':result.returncode,'stderr':result.stderr[-1400:],'stdout':result.stdout[-650:]}),flush=True)
            raise SystemExit(result.returncode)
        return result
    with tempfile.TemporaryDirectory(prefix='milkup-apt-') as disk:
        local=Path(disk)
        # The _apt user must be able to traverse this scratch directory.
        local.chmod(0o755)
        for leaf in ('lists','sources','methods','archives'):
            (local/leaf).mkdir(mode=0o755)
        for name in ('file','copy','store'):
            method=Path('/usr/lib/apt/methods')/name
            assert method.is_file() and method.resolve().parent==method.parent
            (local/'methods'/name).symlink_to(method)
        args=['/usr/bin/apt-get','-o','Dir::Etc::sourcelist=/dev/null',
              '-o','Dir::Etc::sourceparts='+str(local/'sources'),
              '-o','Dir::State::lists='+str(local/'lists'),
              '-o','Dir::Bin::Methods='+str(local/'methods'),
              '-o','Dir::Cache::archives='+str(local/'archives'),
              '--no-install-recommends','--no-remove']
        synthetic=invoke([*args,'--simulate','install',*argv],48)
        plan2=admit_apt_transaction(synthetic.stdout,accepted,current,compare)['packages']
        action_names={p.split(':')[0] for p in plan2}
        assert {p for p,o in options.items() if current.get(p)!=o['version']}<=action_names
        print('MILKUP_GUEST_PACKAGE_SIMULATION '+json.dumps({'actions':len(plan2),'approvedLockSha':sha(plan),
              'verifiedArchives':len(argv),'allArchivesExact':True,'nics':['lo']}),flush=True)
        # --no-download also disables the local Acquire step required to turn apt's
        # cache basenames into actual archive pathnames. Admit only verified ISO
        # file URIs first; no network transport exists in this command or the guest.
        uris=invoke([*args,'--print-uris','--assume-yes','install',*argv],48)
        acquired=prove_file_acquisition(uris.stdout,rows,{options[p]['file'] for p in action_names})
        print('MILKUP_GUEST_APT_FILE_ONLY '+json.dumps({'archives':acquired,'networkMethods':[]}),flush=True)
        assert sorted(x.name for x in Path('/sys/class/net').iterdir())==['lo']
        real=invoke([*args,'--assume-yes','install',*argv],360)
    after_hash,after=package_state()
    assert all(after.get(p)==o['version'] for p,o in options.items()),'Guest post-install version mismatch'
    assert all(k in after for k in current),'Unexpected package removal'
    for k in after:
        if after[k]!=current.get(k):
            assert k in accepted and accepted[k]==after[k],'Unexpected guest package change'
    assert sorted(x.name for x in Path('/sys/class/net').iterdir())==['lo']
    print('MILKUP_GUEST_PACKAGE_INSTALL '+json.dumps({'verifiedPackageVersions':len(argv),
          'actualAptStdoutSha':hashlib.sha256(real.stdout.encode()).hexdigest(),'postDpkgStatusSha':after_hash,
          'engineStarted':False,'nativePdfTested':False}),flush=True)

if __name__=='__main__':
    main()
