"""Create a NoCloud seed and a static payload recipe for a no-engine boot test."""
from pathlib import Path
import argparse, hashlib, json, re

def make(work,nonce):
    if not re.fullmatch('[a-f0-9]{32}',nonce):
        raise ValueError('Expected a unique exact hexadecimal boot nonce')
    (work/'seed').mkdir(mode=0o700)
    # The root of the ISO is visible to the guest's normal UID, which may not
    # equal the CI host UID (e.g. host 1001, guest 1000). This directory contains
    # only a synthetic marker and the guest mounts the ISO read-only.
    (work/'payload').mkdir(mode=0o755)
    marker=b'Milkup guest build: no editor or WebKit process in this boot control.\n'
    specimen=work/'payload'/'milkqa-control.txt'
    specimen.write_bytes(marker)
    specimen.chmod(0o444)
    code="""import hashlib,json,os
from pathlib import Path
p=Path('/mnt/milkqa-seed/milkqa-control.txt')
v=[line.split() for line in Path('/proc/mounts').read_text().splitlines()]
v=[row for row in v if row[1]==str(p.parent)]
assert len(v)==1 and v[0][2]=='iso9660' and {'ro','nosuid','nodev','noexec'}<=set(v[0][3].split(','))
assert hashlib.sha256(p.read_bytes()).hexdigest() == MARKER_SHA
flags=dict(x.split(':',1) for x in Path('/proc/self/status').read_text().splitlines() if ':' in x)
caps=flags['CapEff'].strip()
ifaces=sorted(x.name for x in Path('/sys/class/net').iterdir())
s=Path('/etc/os-release').read_text()
assert 'ID=ubuntu' in s and 'VERSION_ID="26.04"' in s
assert os.getuid()>0 and caps=='0000000000000000' and ifaces==['lo']
print('MILKUP_GUEST_BOOT_CONTROL '+json.dumps(dict(nonce=NONCE,guest='ubuntu-26.04',uid=os.getuid(),effectiveCapabilities=caps,networkInterfaces=ifaces,runtimeStarted=False),separators=(',',':')),flush=True)
""".replace('NONCE',repr(nonce)).replace('MARKER_SHA',repr(hashlib.sha256(marker).hexdigest()))
    data={'preserve_hostname':False,'hostname':'milkqa',
          'users':[{'name':'milkqa','lock_passwd':True,'shell':'/usr/sbin/nologin'}],
          'ssh_pwauth':False,'disable_root':True,'ssh_deletekeys':True,
          'write_files':[{'path':'/opt/milkqa_boot_control.py','permissions':'0644','owner':'root:root','content':code}],
          'runcmd':[
              ['mkdir','-m','0755','/mnt/milkqa-seed'],
              ['mount','-o','ro,nodev,nosuid,noexec','/dev/disk/by-label/MILKQA','/mnt/milkqa-seed'],
              ['sh','-ec','exec runuser -u milkqa -- /usr/bin/python3 /opt/milkqa_boot_control.py > /dev/ttyS0 2>&1'],
              ['umount','/mnt/milkqa-seed'],
              ['systemctl','poweroff','--no-block']]}
    (work/'seed'/'user-data').write_text('#cloud-config\n'+json.dumps(data,indent=2)+'\n')
    (work/'seed'/'meta-data').write_text('instance-id: milkqa-'+nonce+'\nlocal-hostname: milkqa\n')
    (work/'seed'/'network-config').write_text('version: 2\nethernets: {}\n')
    return hashlib.sha256(marker).hexdigest()

if __name__=='__main__':
    p=argparse.ArgumentParser()
    p.add_argument('work',type=Path);p.add_argument('nonce')
    a=p.parse_args()
    print(make(a.work,a.nonce))
