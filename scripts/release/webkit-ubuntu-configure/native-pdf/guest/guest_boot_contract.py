"""Bounded offline Canonical guest boot contract; host never runs guest scripts."""
from pathlib import Path
import hashlib
import json
import re

BASE_SHA='28e6cfe70a195c262710462f8047639f7948b48adcb4a3f1417fe1a53850ab6d'
BASE_NAME='ubuntu-26.04-server-cloudimg-amd64.img'
NONCE=re.compile(r'[a-f0-9]{32}')
WORK_SUBDIR='milk-guest-qa'

def require(ok,message):
    if not ok:
        raise ValueError(message)

def sha(path):
    with path.open('rb') as stream:
        return hashlib.file_digest(stream,'sha256').hexdigest()

def verified_input(work,parent,name):
    root=work.resolve(strict=True)
    require(root.is_absolute() and root==work and root.name==WORK_SUBDIR,'Exact job-owned work area required')
    p=root/parent/name
    require(p.is_file() and not p.is_symlink() and p.resolve(strict=True)==p,'Unexpected input or link')
    require(' ' not in str(p) and ',' not in str(p) and '\\' not in str(p),'Unsafe input file name')
    return p

def check_backing_receipt(text,root):
    """Consume exact qemu-img info --output=json --backing-chain, no guest mounts."""
    require(len(text.encode())<=64*1024,'Unexpected QEMU image info size')
    rows=json.loads(text)
    require(type(rows) is list and len(rows)==2 and all(type(r) is dict for r in rows),'Expected exact two image chain')
    top,base=rows
    overlay=root/'images/boot-overlay.qcow2'
    backing=root/'images'/BASE_NAME
    require(top.get('filename')==str(overlay) and base.get('filename')==str(backing)
            and top.get('full-backing-filename')==str(backing)
            and top.get('backing-filename')==str(backing) and top.get('backing-filename-format')=='qcow2'
            and not any(key in base for key in ('backing-filename','full-backing-filename')),
            'Unexpected guest overlay backing path')
    for row in rows:
        spec=row.get('format-specific',{}).get('data',{})
        require(row.get('format')=='qcow2' and type(row.get('virtual-size')) is int
                and 1_000_000_000<=row['virtual-size']<=30_000_000_000
                and not spec.get('data-file') and not spec.get('encrypted') and not spec.get('corrupt'),
                'Unsupported image format, corruption, or external data file')
    require(base['virtual-size']==3_758_096_384 and top['virtual-size']>=base['virtual-size'],
            'Unexpected virtual disk geometry')
    return rows

def boot_argv(work,exe,base_sha,seed_sha,payload_sha,backing_info):
    """No host share, network, monitor, checkout, or QEMU inherited options.
    The overlay is initialized separately with this exact read-only backing file.
    """
    require(exe==Path('/usr/bin/qemu-system-x86_64') and exe.is_file(),'Stock host emulator required')
    return [str(exe),*boot_options(work,base_sha,seed_sha,payload_sha,backing_info)]

def boot_options(work,base_sha,seed_sha,payload_sha,backing_info):
    for label,h in [('base',base_sha),('seed',seed_sha),('payload',payload_sha)]:
        require(re.fullmatch('[a-f0-9]{64}',h),'Missing '+label+' digest')
    require(base_sha==BASE_SHA,'Wrong Canonical base image digest')
    base=verified_input(work,'images',BASE_NAME)
    seed=verified_input(work,'images','seed.iso')
    payload=verified_input(work,'images','payload.iso')
    overlay=verified_input(work,'images','boot-overlay.qcow2')
    check_backing_receipt(backing_info,work)
    require(sha(base)==base_sha and sha(seed)==seed_sha and sha(payload)==payload_sha,'Unbound guest input')
    console=work/'serial.log'
    require(not console.exists() and not console.is_symlink(),'A new console log is required')
    return ['-machine','q35,accel=tcg','-cpu','max','-smp','2','-m','3072',
            '-nodefaults','-no-user-config','-no-reboot','-display','none','-monitor','none',
            '-nic','none','-serial',f'file:{console}',
            '-drive',f'file={overlay},if=virtio,format=qcow2,cache=none',
            '-drive',f'file={seed},if=ide,media=cdrom,format=raw,readonly=on',
            '-drive',f'file={payload},if=ide,media=cdrom,format=raw,readonly=on']

def parse_control_line(console,nonce):
    require(NONCE.fullmatch(nonce) and len(console.encode())<=2*1024**2,'Unexpected console envelope')
    prefix='MILKUP_GUEST_BOOT_CONTROL '
    lines=[line.strip().removeprefix('milkqa login: ') for line in console.splitlines()]
    rows=[line.removeprefix(prefix) for line in lines if line.startswith(prefix)]
    require(len(rows)==1,'Exactly one guest boot control required')
    row=json.loads(rows[0])
    require(set(row)=={'nonce','guest','uid','effectiveCapabilities','networkInterfaces','runtimeStarted'}
            and row['nonce']==nonce and row['guest']=='ubuntu-26.04'
            and type(row['uid']) is int and row['uid']>0 and row['effectiveCapabilities']=='0000000000000000'
            and row['networkInterfaces']==['lo'] and row['runtimeStarted'] is False,
            'Guest control lacks exact isolation evidence')
    return row

def parse_sandbox_control(console,nonce):
    require(NONCE.fullmatch(nonce) and len(console.encode())<=2*1024**2,'Unexpected console envelope')
    prefix='MILKUP_GUEST_BWRAP_CONTROL '
    rejected='MILKUP_GUEST_BWRAP_REJECTED '
    lines=[line.strip().removeprefix('milkqa login: ') for line in console.splitlines()]
    failures=[json.loads(line.removeprefix(rejected)) for line in lines if line.startswith(rejected)]
    require(not failures,'Stock guest sandbox rejected the ordinary-user helper: '+str(failures)[:440])
    rows=[json.loads(line.removeprefix(prefix)) for line in lines if line.startswith(prefix)]
    require(len(rows)==1,'Exactly one guest sandbox control required')
    r=rows[0]; expected={'nonce','parent','child','binary','imageNetwork','runtimeStarted'}
    require(set(r)==expected and r['nonce']==nonce and r['imageNetwork']=='no-NIC'
            and r['runtimeStarted'] is False and r['binary']=='523da3e7399044be5163aee6f57a77a6bef7454376e28f0a0627920bae1b76b6',
            'Unexpected guest sandbox control')
    p,c=r['parent'],r['child']
    for st in (p,c):
        require(set(st)=={'uid','caps','ifaces','namespaces','appArmorContext'}
                and type(st['uid']) is int and st['uid']>=0 and st['caps']=='0000000000000000'
                and st['ifaces']==['lo'] and set(st['namespaces'])=={'user','pid','net'}
                and isinstance(st['appArmorContext'],str) and 1<=len(st['appArmorContext'])<=100
                and all(re.fullmatch(n+r':\[[0-9]+\]',v) for n,v in st['namespaces'].items()),
                'Guest sandbox process lacks proof')
    require(p['uid']>0 and all(p['namespaces'][n]!=c['namespaces'][n] for n in p['namespaces']),
            'No independent ordinary-user namespace transition')
    return r
