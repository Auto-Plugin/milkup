"""Map already-authenticated SDK runtime paths to exact .deb file ownership."""
from pathlib import Path, PurePosixPath
import hashlib
import re
import subprocess
import tarfile

LIB_ROOTS=('/usr/lib/','/lib/','/usr/lib64/','/lib64/')

def require(ok,why):
    if not ok:
        raise ValueError(why)

def logical_path(value):
    require(isinstance(value,str) and 1<=len(value)<=300,'Unexpected path size')
    prefix=value.removeprefix('./')
    p=PurePosixPath('/'+prefix.lstrip('/'))
    require('..' not in p.parts and str(p)=='/'+prefix.lstrip('/'),'Noncanonical archive member path')
    v=str(p)
    if v.startswith(('/lib/','/lib64/')):
        v='/usr'+v
    return v

def disk_identity(path):
    with path.open('rb') as f:
        return hashlib.file_digest(f,'sha256').hexdigest()

def catalog_members(stream,real_paths,seen_paths,owner):
    basenames={p.rsplit('/',1)[-1] for p in real_paths|seen_paths}
    with tarfile.open(fileobj=stream,mode='r|') as tar:
        for seen,member in enumerate(tar,1):
            require(seen<5_000_000,'Unbounded archive member inventory')
            if member.name.rsplit('/',1)[-1] not in basenames:
                continue
            if not (member.isreg() or member.issym() or member.islnk()):
                continue
            name=logical_path(member.name)
            if name in real_paths or name in seen_paths:
                kind=('regular' if member.isreg() else 'symlink' if member.issym() else 'hardlink')
                row={'package':owner,'kind':kind}
                if kind!='regular':
                    row['linkTarget']=member.linkname
                yield name,row

def owners(root,locked,wanted):
    """Run only in already-authenticated harness; verify size/hash of each archive
    again immediately before streaming. Caller has already validated the indexes
    and determined exact observed, canonical source files for SONAMEs.
    """
    root=root.resolve(strict=True)
    paths={logical_path(p) for p in wanted}
    require(0<len(paths)<=1200 and all(p.startswith(LIB_ROOTS) for p in paths),'Unexpected runtime owner scope')
    found={}
    require(len(locked) in (839,855),'Unexpected signed package count')
    for row in locked:
        name=row['file']
        require(re.fullmatch(r'[A-Za-z0-9+~._:-]+[.]deb',name),'Noncanonical locked archive name')
        package=root/name
        require(package.is_file() and package.resolve(strict=True)==package
                and package.stat().st_size==row['bytes'] and disk_identity(package)==row['sha256'],
                'Verified archive missing or changed before ownership scan')
        owner={'name':row['package'],'version':row['version'],'archiveSha256':row['sha256']}
        with subprocess.Popen(['/usr/bin/dpkg-deb','--fsys-tarfile',str(package)],
                              stdout=subprocess.PIPE,stderr=subprocess.PIPE,
                              env={'PATH':'/usr/bin:/bin','LANG':'C.UTF-8'}) as p:
            try:
                for path,info in catalog_members(p.stdout,paths,set(),owner):
                    require(path not in found,'Multiple admitted owners for '+path)
                    found[path]=info
                require(p.wait(timeout=25)==0,'Archive inventory command failed')
            finally:
                if p.poll() is None:
                    p.kill()
                    p.wait(timeout=5)
    return found,sorted(paths-found.keys())
