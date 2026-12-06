"""Draft: assign one narrowly scoped diagnostic path on an ephemeral CI host.

No system package changes. Only a fresh root-owned private directory, populated
by fixed install/ln CLIs, then rechecked as ordinary account. Never run locally.
"""
from pathlib import Path, PurePosixPath
import platform, hashlib, json, os, re, stat, subprocess
from stage_runtime_contract import PREFIX, LIBDIR, LIBEXEC, LIBRARIES, PROCESSES, INJECTED, file_digest, require

DEST=Path(PREFIX)
GROUPS={
    'file':{f'{LIBEXEC}/{name}' for name in PROCESSES}|{f'{LIBDIR}/webkit2gtk-4.1/injected-bundle/{INJECTED}'},
    'alias':{f'{LIBDIR}/{name}{suffix}' for name in LIBRARIES for suffix in ('','.0')},
    'versioned':{f'{LIBDIR}/libwebkit2gtk-4.1.so.0.24.6',
                 f'{LIBDIR}/libjavascriptcoregtk-4.1.so.0.11.10'},
}

def validate_stage(stage,manifest):
    require(stage.is_absolute() and stage.resolve()==stage and stage.is_dir(),'Invalid ephemeral staging root')
    require(manifest.get('mountPrefix')==PREFIX,'Private-stage diagnostic prefix changed')
    expected=set().union(*GROUPS.values())
    files=manifest.get('entries')
    require(isinstance(files,dict) and set(files)==expected,'Stage contains missing or unrecognized entries')
    requested_dirs={str(parent) for rel in expected for parent in PurePosixPath(rel).parents if str(parent)!='.'}
    claimed,dirs=set(),set()
    for obj in stage.rglob('*'):
        rel=str(obj.relative_to(stage))
        if obj.is_symlink() or obj.is_file():
            claimed.add(rel)
        elif obj.is_dir():
            dirs.add(rel)
        else:
            raise ValueError('Nonregular private stage member')
    require(claimed==expected and dirs==requested_dirs, 'Unexpected filesystem member')
    for rel,read in files.items():
        p=stage/rel
        if rel in GROUPS['alias']:
            require(set(read)=={'symlink'} and p.is_symlink(),'SONAME expected as a symlink')
            name=read['symlink']
            require(isinstance(name,str) and name==Path(name).name and (p.parent/name).resolve()==p.resolve()
                    and p.readlink()==Path(name),'Alias points away from its declared file')
            canonical=f'{LIBDIR}/{name}'
            require(canonical in GROUPS['versioned'],'Alias target is not the admitted versioned DSO')
            require(name.startswith(p.name+'.'),'Alias target does not match its SONAME')
            expected_alias=next(a for a in LIBRARIES if name.startswith(a+'.'))
            require(p.name in (expected_alias,expected_alias+'.0'),'Alias targets the wrong library')
        else:
            require(set(read)=={'bytes','sha256'} and p.resolve()==p and p.is_file()
                    and 4096<=read['bytes']<=2*1024**3 and p.stat().st_size==read['bytes']
                    and re.fullmatch('[0-9a-f]{64}',read['sha256'])
                    and file_digest(p)==read['sha256'],'Unexpected staged ELF bytes or metadata')
    return files

def root_dir(q):
    st=q.lstat()
    require(stat.S_ISDIR(st.st_mode) and st.st_uid==0 and not st.st_mode&0o022,
            'Root-owned, nonwritable directory required')
    require(q.resolve()==q,'Destination directory traverses a symlink')

def deploy(stage,manifest,env):
    distro=platform.freedesktop_os_release()
    require(os.getuid()>0 and platform.machine()=='x86_64' and distro.get('ID')=='ubuntu'
            and distro.get('VERSION_ID')=='26.04','Expected ordinary supported Ubuntu runner')
    require(env.get('GITHUB_ACTIONS')=='true' and env.get('RUNNER_ENVIRONMENT')=='github-hosted'
            and env.get('GITHUB_REPOSITORY')=='Auto-Plugin/milkup' and env.get('GITHUB_REF')=='refs/heads/v2'
            and env.get('GITHUB_RUN_ATTEMPT')=='1','No system-side activity outside exact hosted v2')
    scratch_env=env.get('RUNNER_TEMP','')
    require(bool(scratch_env),'Owned runner scratch is required')
    scratch=Path(scratch_env)
    require(scratch.is_absolute() and scratch.resolve()==scratch
            and stage.is_relative_to(scratch) and stage!=scratch,'Input is not owned runner scratch')
    files=validate_stage(stage,manifest)

    def sudo(*args):
        return subprocess.run(['/usr/bin/sudo','-n','--',*map(str,args)],timeout=45,
                              check=True,capture_output=True,env={'PATH':'/usr/bin:/bin','LANG':'C.UTF-8'})
    root_dir(Path('/'))
    root_dir(Path('/opt'))
    for parent in (Path('/opt/milkup'),Path('/opt/milkup/runtime-qa')):
        if not parent.exists() and not parent.is_symlink():
            sudo('/usr/bin/install','-d','-m','0755','--',parent)
        root_dir(parent)
    require(not DEST.exists() and not DEST.is_symlink(),'Never overwrite prior private stage')
    sudo('/usr/bin/install','-d','-m','0755','--',DEST)
    root_dir(DEST)
    directories={DEST}
    for rel in sorted(files):
        target=DEST/rel
        for parent in reversed(target.parents):
            if parent==DEST or not parent.is_relative_to(DEST) or parent in directories:
                continue
            sudo('/usr/bin/install','-d','-m','0755','--',parent)
            root_dir(parent)
            directories.add(parent)
        require(not target.exists() and not target.is_symlink(),'Unexpected existing target')
        if rel in GROUPS['alias']:
            sudo('/usr/bin/ln','-sT','--',files[rel]['symlink'],target)
        else:
            mode='0555' if rel.startswith(LIBEXEC+'/') else '0444'
            sudo('/usr/bin/install','-m',mode,'--',stage/rel,target)
    validate_stage(DEST,manifest)
    for rel in files:
        target=DEST/rel
        st=target.lstat()
        require(st.st_uid==0,'Private-stage file not root-owned')
        if not target.is_symlink():
            require(not st.st_mode&0o222 and not os.access(target,os.W_OK),
                    'Ordinary application user can modify stage')
    return {'scope':'ephemeral-private-test-prefix-only','rootOwnedStageProtected':True,
            'systemPackagesChanged':False,'nativePdfTested':False,'productInstalled':False}
