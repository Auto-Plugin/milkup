"""Stage only reviewed GTK3/API4.1 files from one authenticated Ninja build.

The caller must mount this tree read-only at the fixed prefix inside its
disposable namespace. No loading or tests are performed by this module.
"""
from pathlib import Path, PurePosixPath
import hashlib
import os
import re
import shutil
import stat
import struct

PREFIX='/opt/milkup/runtime-qa/webkitgtk-2.54.3-855e58cc8ad531cc'
LIBDIR='lib/x86_64-linux-gnu'
LIBEXEC=LIBDIR+'/webkit2gtk-4.1'
# Actual CMake targets, not the similarly named object subtargets.
TARGETS=('WebKit','WebProcess','NetworkProcess','GPUProcess','webkit2gtkinjectedbundle')
PROCESSES=('WebKitWebProcess','WebKitNetworkProcess','WebKitGPUProcess')
LIBRARIES=('libwebkit2gtk-4.1.so','libjavascriptcoregtk-4.1.so')
INJECTED='libwebkit2gtkinjectedbundle.so'


def require(v, msg):
    if not v:
        raise ValueError(msg)


def file_digest(path):
    with path.open('rb') as stream:
        return hashlib.file_digest(stream,'sha256').hexdigest()


def parse_targets(report):
    require(len(report.encode()) < 16*1024**2,'Unexpectedly large Ninja target listing')
    actual={}
    for line in report.splitlines():
        name, sep, rule = line.rpartition(': ')
        if not sep or rule == 'phony':
            continue
        leaf = PurePosixPath(name).name
        if leaf in (*PROCESSES, INJECTED):
            want = leaf
        elif any(re.fullmatch(re.escape(x)+r'\.\d+\.\d+\.\d+',leaf) for x in LIBRARIES):
            want = next(x for x in LIBRARIES if leaf.startswith(x+'.'))
        else:
            continue
        p=PurePosixPath(name)
        require(not p.is_absolute() and '..' not in p.parts and p.as_posix()==name,
                'Expected only canonical relative Ninja outputs')
        require(want not in actual,'Runtime output is ambiguous')
        require('LINKER' in rule, 'Runtime output is not a link-producing rule')
        actual[want]=name
    require(set(actual)==set((*PROCESSES,*LIBRARIES,INJECTED)),'Missing explicit runtime targets')
    return actual


def parse_dynamic(output, key, basename):
    deps=re.findall(r'\(NEEDED\).*?\[(.*?)\]',output)
    rp=re.findall(r'\((?:RUNPATH|RPATH)\).*?\[(.*?)\]',output)
    sonames=re.findall(r'\(SONAME\).*?\[(.*?)\]',output)
    require(rp==[f'{PREFIX}/{LIBDIR}'],'Incorrect or ambiguous runtime lookup path')
    require(bool(deps) and len(deps)==len(set(deps)) and
            all(re.fullmatch(r'[A-Za-z0-9+._-]+[.]so(?:[.][A-Za-z0-9+._-]+)?',d) for d in deps),
            'Noncanonical dynamic dependency')
    if key in LIBRARIES:
        expected='.'.join(basename.split('.')[:-2])
        require(expected.startswith(key+'.') and sonames==[expected],'SONAME does not match the linked artifact')
        return expected
    require(not sonames or (key==INJECTED and sonames==[INJECTED]),'Unexpected executable/module SONAME')
    return None


def elf_type(path, executable):
    st=path.lstat()
    require(stat.S_ISREG(st.st_mode) and 4096 <= st.st_size <= 2*1024**3,
            'Linked runtime artifact is not a bounded regular file')
    require(st.st_mode&0o6022==0,'Unexpected write/set-ID bits')
    if executable:
        require(st.st_mode&0o111,'Executable mode missing')
    with path.open('rb') as f:
        raw=f.read(64)
    require(len(raw)==64 and raw[:6]==b'\x7fELF\x02\x01'
            and struct.unpack_from('<HH',raw,16) in ({(2,62),(3,62)} if executable else {(3,62)}),
            'Not an expected amd64 dynamic ELF')
    return st


def stage(build, root, targets, dynamic):
    build=build.resolve()
    require(root.is_absolute() and root.resolve()==root and not root.exists(),
            'A new owned absolute stage destination is required')
    require(root.is_relative_to(build.parent) and not root.is_relative_to(build),
            'Staging must stay in the isolated work area outside the build tree')
    require(set(targets)==set((*PROCESSES,*LIBRARIES,INJECTED)),'Unreviewed stage selection')
    plan=[]
    for key, name in sorted(targets.items()):
        original=build/name
        require(original.resolve()==original and original.is_relative_to(build),
                'Resolved build artifact cannot traverse a symlink')
        basename=original.name
        if key in LIBRARIES:
            require(re.fullmatch(re.escape(key)+r'\.\d+\.\d+\.\d+',basename),'Invalid library filename')
        else:
            require(key==basename,'Unexpected executable or bundle filename')
        st=elf_type(original,key in PROCESSES)
        soname=parse_dynamic(dynamic(original),key,basename)
        subdir=(LIBDIR if key in LIBRARIES else LIBEXEC if key in PROCESSES
                else LIBDIR+'/webkit2gtk-4.1/injected-bundle')
        plan.append((original, st.st_size, subdir, soname, key))
    root.mkdir(mode=0o700)
    entries={}
    for original, size, subdir, soname, key in plan:
        dest=root/subdir/original.name
        dest.parent.mkdir(parents=True,exist_ok=True)
        with original.open('rb') as src, dest.open('xb') as out:
            shutil.copyfileobj(src,out,1024*1024)
        dest.chmod(0o555 if key in PROCESSES else 0o444)
        require(size==dest.stat().st_size and file_digest(original)==file_digest(dest),'Staged bytes differ')
        entries[str(dest.relative_to(root))]={'bytes':size,'sha256':file_digest(dest)}
        if soname:
            for name in (soname,key):
                link=dest.parent/name
                link.symlink_to(dest.name)
                require(link.resolve()==dest,'Staged alias escaped its library')
                entries[str(link.relative_to(root))]={'symlink':dest.name}
    return {'mountPrefix':PREFIX,'entries':entries,'restrictedToFixtureRunner':True,
            'installedProduct':False,'nativePdfTested':False}
