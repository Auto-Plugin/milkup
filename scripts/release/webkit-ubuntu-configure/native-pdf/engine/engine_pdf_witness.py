"""Engine test only. Verify owned processes and exact mapped runtime for real PDFs.

Run inside the previously qualified out-of-network SDK namespace, after binding
the staged prefix read-only and starting the owned display/D-Bus session.
"""
from pathlib import Path
import hashlib
import json
import os
import re
import subprocess
import sys
import time

from stage_runtime_contract import PREFIX, LIBDIR, LIBEXEC

PROC=Path('/proc')
ROOT=Path(PREFIX)
TRACKED=('libwebkit2gtk-4.1.so.','libjavascriptcoregtk-4.1.so.')
SAMPLES=('links','no-links')
WEB_PROCESS=ROOT/LIBEXEC/'WebKitWebProcess'


def require(v,msg):
    if not v:
        raise ValueError(msg)


def digest(file):
    with file.open('rb') as f:
        return hashlib.file_digest(f,'sha256').hexdigest()


def process_info(text):
    fields=text.rsplit(') ',1)[1].split()
    return int(fields[1]),int(fields[19])  # PPID and start time per proc_pid_stat(5)


def owned_tree(snapshot, root, birth, limit=9):
    require(snapshot.get(root,(0,0))[1]==birth,'Print helper process changed')
    owned={root}
    for _ in range(limit):
        found={pid for pid,(ppid,_) in snapshot.items() if ppid in owned}
        if found <= owned: return owned
        owned |= found
    raise ValueError('Unexpectedly deep print process tree')


def snapshot():
    result={}
    for d in PROC.iterdir():
        if d.name.isdigit():
            try:
                result[int(d.name)]=process_info((d/'stat').read_text())
            except (FileNotFoundError,ProcessLookupError,PermissionError):
                continue
    require(len(result)<=4096,'Process sample exceeded namespace budget')
    return result


def mapped_paths(mapping):
    require(len(mapping)<=2*1024**2,'Process mapping report exceeded its bound')
    result=set()
    for row in mapping.splitlines():
        fields=row.split(maxsplit=5)
        if len(fields)==6 and fields[5].startswith('/'):
            file=fields[5]
            if any(Path(file).name.startswith(p) for p in TRACKED):
                result.add(file)
            # Linux maps " (deleted)" after the full pathname, not in a sixth field.
    return result


def admitted_libraries(doc):
    require(doc.get('mountPrefix')==PREFIX and isinstance(doc.get('entries'),dict)
            and len(doc['entries'])==10,'Verified minimal stage manifest required')
    mapped={}
    for key,value in doc['entries'].items():
        path=ROOT/key
        require(path.is_relative_to(ROOT) and '..' not in path.parts,'Stage member escaped its root')
        if 'sha256' in value:
            require(re.fullmatch('[a-f0-9]{64}',value['sha256'])
                    and path.resolve()==path and path.is_file()
                    and path.stat().st_size == value['bytes']
                    and digest(path)==value['sha256'],'Staged runtime file differs')
            if key.startswith(LIBDIR+'/') and any(path.name.startswith(p) for p in TRACKED):
                mapped[str(path)]=value['sha256']
        else:
            require(path.is_symlink() and path.parent/path.readlink()==path.resolve()
                    and path.resolve().parent==path.parent,'Staged alias is unexpected')
    require(len(mapped)==2 and WEB_PROCESS.is_file(),'Missing staged WebKit pair or local WebProcess')
    return set(mapped)


def inspect_child(parent, birth, expected, owned):
    ns_names=('pid','net')
    base={name:os.readlink(PROC/str(parent)/'ns'/name) for name in ns_names}
    for pid in owned-{parent}:
        folder=PROC/str(pid)
        try:
            original=process_info((folder/'stat').read_text())
            image=os.readlink(folder/'exe')
            if image!=str(WEB_PROCESS):
                continue
            if mapped_paths((folder/'maps').read_text())!=expected:
                continue
            ns={name:os.readlink(folder/'ns'/name) for name in ns_names}
            current=process_info((folder/'stat').read_text())
            if original!=current or process_info((PROC/str(parent)/'stat').read_text())[1]!=birth:
                continue
            require(all(base[x]!=ns[x] for x in ns_names),'Real WebProcess did not enter child PID/network namespaces')
            return {'webProcessInOwnPidAndNetwork':True,'matchedImage':True,
                    'matchedMappedLibraries':True}
        except (FileNotFoundError,ProcessLookupError,PermissionError):
            continue
    return None


def run(sample,directory,expected):
    inputfile=directory/(sample+'.html')
    output=directory/(sample+'.pdf')
    maps=directory/(sample+'-main.maps')
    require(inputfile.is_file() and not inputfile.is_symlink() and not output.exists() and not maps.exists(),
            'Owned fresh test files expected')
    log_file=directory/(sample+'-print.log')
    with log_file.open('xb') as log:
        helper=subprocess.Popen(['/work/print-probe',str(inputfile),str(output),str(maps)],
                                stdout=log,stderr=subprocess.STDOUT,start_new_session=True)
        observed=None
        try:
            birth=process_info((PROC/str(helper.pid)/'stat').read_text())[1]
            deadline=time.monotonic()+55
            while helper.poll() is None and time.monotonic()<deadline:
                if observed is None:
                    listing=snapshot()
                    if listing.get(helper.pid,(0,0))[1]==birth:
                        try:
                            observed=inspect_child(helper.pid,birth,expected,owned_tree(listing,helper.pid,birth))
                        except (FileNotFoundError,ProcessLookupError):
                            pass
                time.sleep(.04)
            if helper.poll()!=0:
                # Owned synthetic fixture log only; never expose the unbounded
                # guest serial log or user data. Keep subprocess failure fatal.
                with log_file.open('rb') as witness_log:
                    witness_log.seek(max(0,log_file.stat().st_size-630))
                    snippet=witness_log.read(630).decode(errors='replace')
                phases=set()
                with log_file.open('rb') as witness_log:
                    if log_file.stat().st_size<=512*1024:
                        phase_stream=witness_log.read(512*1024)
                        phases=set(re.findall(rb'^NATIVE_PRINT_PHASE ([a-z-]{1,32})$',phase_stream,re.M))
                approved=[b'load-submit',b'load-started',b'load-committed',b'load-finished',
                          b'load-failed',b'web-process-terminated',b'print-submit',b'print-failed',b'print-finished']
                bounded=','.join(p.decode('ascii') for p in approved if p in phases)
                raise ValueError(f'{sample}: actual WebKit print failed or timed out (status={helper.poll()} phases={bounded}): {snippet}')
        finally:
            if helper.poll() is None:
                helper.terminate()
                try: helper.wait(timeout=4)
                except subprocess.TimeoutExpired: helper.kill();helper.wait(timeout=4)
    require(observed is not None,'Owned exact sandboxed WebProcess was not observed')
    require(maps.is_file() and maps.stat().st_size<=2*1024**2 and mapped_paths(maps.read_text())==expected,
            'Main print process mapped the wrong WebKitGTK/JSC')
    require(output.is_file() and not output.is_symlink() and 1024<=output.stat().st_size<=20*1024**2,
            'Actual bounded PDF file expected')
    with output.open('rb') as f:
        require(f.read(5)==b'%PDF-', 'Native output is not PDF')
    return {'inputSha256':digest(inputfile),'outputSha256':digest(output),
            'exactMainProcessLibraries':True,**observed}


if __name__=='__main__':
    require(os.getuid()>0 and os.environ.get('DISPLAY')==':93'
            and bool(os.environ.get('XAUTHORITY')) and bool(os.environ.get('DBUS_SESSION_BUS_ADDRESS'))
            and not any(os.environ.get(k) for k in ('LD_LIBRARY_PATH','LD_PRELOAD','WEBKIT_DISABLE_SANDBOX_THIS_IS_DANGEROUS')),
            'Test-only display and isolated default loader required')
    require(len(sys.argv)==3,'Expected staged runtime manifest and owned fixture directory')
    witness=admitted_libraries(json.loads(Path(sys.argv[1]).read_text()))
    directory=Path(sys.argv[2])
    require(directory.is_absolute() and directory.resolve()==directory and directory.is_relative_to(Path('/work')),
            'Fixture directory must be owned and isolated')
    print(json.dumps({sample:run(sample,directory,witness) for sample in SAMPLES}))
