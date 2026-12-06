"""Run cheap nested-sandbox/mount integrity QA before any large WebKit build.

Requires the existing authenticated Ubuntu SDK Namespace and an ordinary hosted
runner. The host exposes only WebKitGTK's five mandatory sysfs trees read-only.
No network, host profile, install, app or browser engine is run in this probe.
"""
from pathlib import Path
import hashlib
import json
import os
import stat

PREFIX='/opt/milkup/runtime-qa/webkitgtk-2.54.3-855e58cc8ad531cc'
SYS=('/sys/block','/sys/bus','/sys/class','/sys/dev','/sys/devices')
MARKER=b'Milkup read-only staged runtime preflight; no private data.\n'

NESTED = r'''
from pathlib import Path
import errno, hashlib, json, os, subprocess

PREFIX='/opt/milkup/runtime-qa/webkitgtk-2.54.3-855e58cc8ad531cc'
SYS=('/sys/block','/sys/bus','/sys/class','/sys/dev','/sys/devices')
KEYS=('user','pid','net')
assert os.getuid()>0 and '/work' not in os.environ.get('PATH','')
assert not (Path('/work/host-outside-namespace-sentinel').exists())
before={k:os.readlink('/proc/self/ns/'+k) for k in KEYS}
# Only SDK runtime assets for Python, exact native WebKit mandatory sysfs nodes,
# the marked private prefix, and namespace-local proc/dev/tmp.
args=['/usr/bin/bwrap','--die-with-parent','--new-session','--unshare-user','--unshare-pid',
      '--unshare-net','--unshare-uts','--clearenv','--ro-bind','/usr','/usr',
      '--ro-bind','/etc','/etc','--proc','/proc','--dev','/dev','--tmpfs','/tmp']
for name in ('lib','lib64','bin','sbin'):
    source=Path('/'+name)
    if source.is_symlink():
        target=os.readlink(source)
        assert target in ('usr/'+name,'/usr/'+name)
        args.extend(['--symlink',target,'/'+name])
    elif source.is_dir():
        args.extend(['--ro-bind',str(source),str(source)])
for sys in SYS:
    assert Path(sys).is_dir()
    args.extend(['--ro-bind',sys,sys])
args += ['--ro-bind',PREFIX,PREFIX,'--chdir','/','--setenv','PATH','/usr/bin:/bin',
         '--setenv','LANG','C.UTF-8','--','/usr/bin/python3','-c',r"""
from pathlib import Path
import errno, hashlib, json, os
dir=Path('/opt/milkup/runtime-qa/webkitgtk-2.54.3-855e58cc8ad531cc')
marker=dir/'qa-marker'
assert not Path('/work').exists() and os.getuid()>0
sys_mounts={'/sys/'+x for x in ('block','bus','class','dev','devices')}
assert all(Path(x).is_dir() for x in sys_mounts)
readonly={r[4] for r in (l.split() for l in Path('/proc/self/mountinfo').read_text().splitlines())
          if len(r)>6 and 'ro' in r[5].split(',')}
assert sys_mounts | {str(dir)} <= readonly, 'Expected readonly mount table not observed'
try:
    fd=os.open(marker,os.O_WRONLY)
except OSError as e:
    assert e.errno in {errno.EROFS,errno.EACCES},e.errno
else:
    os.close(fd)
    raise RuntimeError('Marked trusted runtime unexpectedly writable')
s=Path('/proc/self/status').read_text()
assert '\nCapEff:\t0000000000000000\n' in s
print(json.dumps({'namespace':{k:os.readlink('/proc/self/ns/'+k) for k in ('user','pid','net')},
                  'marker':hashlib.sha256(marker.read_bytes()).hexdigest(),'readOnly':True,
                  'uid':os.getuid(),'hiddenOuterWork':True,'noEffectiveCaps':True}))
"""]
out=subprocess.check_output(args,text=True,timeout=18)
result=json.loads(out)
assert set(result['namespace'])==set(KEYS)
assert all(before[k]!=result['namespace'][k] for k in KEYS)
assert result['marker']==hashlib.sha256(Path(PREFIX+'/qa-marker').read_bytes()).hexdigest()
assert result['uid']==os.getuid()
result.pop('namespace')
print(json.dumps({'nestedUserPidNetwork':True,**result}))
'''


def require(v,msg):
    if not v:
        raise ValueError(msg)


def check_runner_sysfs(source):
    require(source.resolve()==source and source.is_dir(),'Mandatory runner sysfs path missing')


def construct_mounts(base, sdk, stage, work):
    sdk,stage,work=Path(sdk),Path(stage),Path(work)
    require(all(p.is_absolute() and p.resolve()==p and p.is_dir() for p in (sdk,stage,work)),
            'Noncanonical host directories')
    require(stage.is_relative_to(work) and stage!=work and not stage.is_relative_to(sdk),
            'Stage must be a distinct owned work subdirectory')
    require(base.count('--')==1 and base[0]=='/usr/bin/bwrap'
            and all(base.count(flag)==1 for flag in ('--unshare-user','--unshare-pid','--unshare-net','--clearenv')),
            'Existing strict SDK namespace required')
    require(tuple(base[base.index('--ro-bind')+1:base.index('--ro-bind')+3])==(str(sdk),'/'),
            'Namespace base must be an authenticated read-only SDK root')
    mounts = []
    for at in (*SYS,PREFIX):
        p=sdk/at.lstrip('/')
        require(p.resolve()==p,'SDK mountpoint traverses symlink')
        p.mkdir(parents=True,exist_ok=True)
        require(p.is_dir() and not any(p.iterdir()),'SDK mountpoint must not hide data')
        if at != PREFIX:
            source=Path(at)
            check_runner_sysfs(source)
        else:
            source=stage
        mounts += ['--ro-bind',str(source),at]
    pos=base.index('--')
    return [*base[:pos],*mounts,*base[pos:]]


def run_nested_probe(m, ns):
    work=ns.execution.resolve()
    stage=work/'qa-readonly-probe'
    stage.mkdir(mode=0o700)
    (stage/'qa-marker').write_bytes(MARKER)
    script=work/'qa-nested-probe.py'
    script.write_text(NESTED)
    base=ns.argv(['/usr/bin/python3','/work/'+script.name])
    argv=construct_mounts(base,ns.sdk,stage,work)
    m.PHASE='isolated-nested-webkit-prerequisite'
    result=json.loads(m.run(argv,'qa-nested-ordinary-bwrap',45,
                            {'PATH':'/usr/bin:/bin','LANG':'C.UTF-8'},work))
    require(result.get('marker')==hashlib.sha256(MARKER).hexdigest()
            and result.get('nestedUserPidNetwork') is True and result.get('readOnly') is True
            and result.get('hiddenOuterWork') is True and result.get('noEffectiveCaps') is True
            and isinstance(result.get('uid'),int) and result['uid']>0,
            'Nested isolation or immutable stage control failed')
    m.emit(status='passed-nested-namespace-prerequisite-only',nativePdfTested=False,**result)


def main(argv):
    from object_compile_probe import load_module
    require(len(argv)==1, 'Expected new, isolated work directory')
    runner=load_module('milk_nested_prerequisite_entry',Path(__file__).resolve().parent/'run-rebased-sdk.py')
    runner.run(Path(argv[0]),after_resource=lambda m,ns,*_:run_nested_probe(m,ns))


if __name__=='__main__':
    import sys
    main(sys.argv[1:])
