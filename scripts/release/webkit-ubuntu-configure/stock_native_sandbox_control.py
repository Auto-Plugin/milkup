"""Small hosted Ubuntu control, no build/installer/credentials/network traffic."""
import errno, hashlib, json, os, platform, socket, stat, subprocess, sys
from pathlib import Path

NS=('user','pid','net')
BWRAP=Path('/usr/bin/bwrap')

def process_facts():
    status={k:v.strip() for k,v in (line.split(':',1) for line in
            Path('/proc/self/status').read_text().splitlines() if ':' in line)}
    try:
        aa=Path('/proc/self/attr/current').read_text().strip()
    except OSError:
        aa=None
    return {'uid':os.getuid(),'gid':os.getgid(),'noEffectiveCaps':int(status['CapEff'],16)==0,
            'noNewPrivileges':status['NoNewPrivs']=='1',
            'seccompFilters':int(status.get('Seccomp_filters','0')),
            'apparmorState':'unconfined' if aa=='unconfined' else 'confined' if aa else 'unavailable',
            'namespace':{k:os.readlink('/proc/self/ns/'+k) for k in NS}}

def verify_socket_policy():
    for af in (socket.AF_INET,socket.AF_INET6,socket.AF_PACKET):
        try:
            with socket.socket(af, socket.SOCK_STREAM): pass
        except OSError as err:
            assert err.errno==errno.EPERM, (af,err.errno)
        else:
            raise AssertionError('Socket policy absent')
    with socket.socket(socket.AF_NETLINK,socket.SOCK_RAW,socket.NETLINK_ROUTE): pass
    a,b=socket.socketpair(socket.AF_UNIX)
    with a,b:
        a.sendall(b'private-local')
        assert b.recv(13)==b'private-local'

def require_child(facts):
    assert facts['uid']>0 and facts['noEffectiveCaps'] and facts['noNewPrivileges'] and facts['seccompFilters']>0

def main():
    assert os.getuid()>0 and platform.machine()=='x86_64' and sys.platform=='linux'
    if sys.argv[1:]==['--sandbox-child']:
        verify_socket_policy()
        facts=process_facts()
        require_child(facts)
        assert not Path('/home').exists() and not Path('/work').exists()
        print(json.dumps(facts));return
    assert sys.argv[1:]==['--host-preflight']
    distro=platform.freedesktop_os_release()
    assert distro['ID']=='ubuntu' and distro['VERSION_ID']=='26.04'
    assert os.environ.get('GITHUB_ACTIONS')=='true' and os.environ.get('RUNNER_ENVIRONMENT')=='github-hosted'
    assert BWRAP.resolve()==BWRAP and BWRAP.is_file()
    st=BWRAP.stat()
    assert st.st_uid==0 and stat.S_ISREG(st.st_mode) and not(st.st_mode&0o6022)
    before=process_facts()
    require_child(before)
    verify_socket_policy()
    s=Path(__file__).resolve()
    args=[str(BWRAP),'--die-with-parent','--new-session','--unshare-user','--unshare-pid',
          '--unshare-net','--unshare-uts','--unshare-ipc','--clearenv',
          '--ro-bind','/usr','/usr','--proc','/proc','--dev','/dev','--tmpfs','/tmp']
    for name in ('lib','lib64','bin','sbin'):
        path=Path('/'+name)
        assert path.is_symlink() and os.readlink(path) in ('usr/'+name,'/usr/'+name)
        args+=['--symlink',os.readlink(path),str(path)]
    args+=['--ro-bind',str(s),'/fixture.py','--chdir','/','--setenv','PATH','/usr/bin:/bin',
           '--setenv','LANG','C.UTF-8','--','/usr/bin/python3','-B','/fixture.py','--sandbox-child']
    child=subprocess.run(args,capture_output=True,text=True,timeout=18,
                         env={'LANG':'C.UTF-8','PATH':'/usr/bin:/bin'})
    if child.returncode:
        error=child.stderr.lower()
        reason='namespace-denied' if any(w in error for w in ('not permitted','no permissions','failed to create')) else 'other-child-failure'
        print(json.dumps({'stage':'stock-bwrap-as-filtered-ordinary-user',
                          'status':'failed','reason':reason,'code':child.returncode,
                          'hostAppArmor':before['apparmorState']}),flush=True)
        raise SystemExit(1)
    assert len(child.stdout)<4096
    after=json.loads(child.stdout)
    assert before['uid']==after['uid'] and before['gid']==after['gid']
    assert after['seccompFilters']>=before['seccompFilters']
    assert all(before['namespace'][k]!=after['namespace'][k] for k in NS)
    print(json.dumps({'status':'qualified-stock-sandbox-under-process-network-policy-only',
                      'bwrapSha256':hashlib.sha256(BWRAP.read_bytes()).hexdigest(),
                      'hostAppArmor':before['apparmorState'],'sandboxAppArmor':after['apparmorState'],
                      'nonroot':True,'separateUserPidNetwork':True,'inetDeniedInBoth':True,
                      'unixAndNetlinkAllowedInBoth':True,'nativeWebKitTested':False,
                      'nativePdfTested':False,'productTested':False}))
if __name__=='__main__':
    main()
