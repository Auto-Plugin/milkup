"""Bundle exact approved packages in no-network guest-owned read-only inputs."""
from pathlib import Path
import argparse,hashlib,json,os,re,shutil

HERE=Path(__file__).resolve().parent
D=HERE/'ubuntu-guest-solver'

def sha(path):
    with path.open('rb') as f:
        return hashlib.file_digest(f,'sha256').hexdigest()

def make(work,nonce,gtk_control=False,*,archive_input=None):
    if not re.fullmatch('[a-f0-9]{32}',nonce):
        raise ValueError('Expected unique guest test nonce')
    archives_input=archive_input if archive_input is not None else D
    assert archives_input.resolve()==archives_input and archives_input.is_dir()
    plan=archives_input/'approved-apt-resolved.json';receipt=archives_input/'verified-archives-summary.json'
    r=json.loads(receipt.read_text())
    assert r['inputPlanSha256']==sha(plan) and r['status']=='read-only-guest-archives-verified' and r['count']==242
    assert r['archiveBytes']<300*1024**2 and r['installed'] is False
    want=json.loads(plan.read_text())
    assert len(want['packages'])==242
    (work/'seed').mkdir(mode=0o700)
    (work/'payload').mkdir(mode=0o755)
    archives=work/'payload'/'verified-archives'
    archives.mkdir(mode=0o755)
    for row in want['packages']:
        name=row['file']
        assert re.fullmatch(r'[A-Za-z0-9+~._:-]+[.]deb',name)
        src=archives_input/'verified-archives'/name
        assert src.is_file() and not src.is_symlink() and src.stat().st_size==row['bytes'] and sha(src)==row['sha256']
        os.link(src,archives/name)
    shutil.copyfile(plan,work/'payload'/plan.name)
    shutil.copyfile(HERE/'exact-sdk-direct-dso-47637274452.json',work/'payload'/'exact-sdk-direct-dso-47637274452.json')
    files=[]
    scripts=['apply_guest_exact_packages.py','offline_apt_transaction.py','verify_guest_direct_libraries.py']
    if gtk_control:
        scripts.append('probe_guest_gtk_pdf.py')
    for script in scripts:
        body=(HERE/script).read_text()
        compile(body,script,'exec')
        files.append({'path':'/opt/'+script,'permissions':'0644','owner':'root:root','content':body})
    shell='MILKUP_APPROVED_PLAN_SHA='+sha(plan)+' /usr/bin/python3 -B /opt/apply_guest_exact_packages.py >> /dev/ttyS0 2>&1'
    verify='runuser -u milkqa -- /usr/bin/python3 -I /opt/verify_guest_direct_libraries.py /mnt/milkqa-seed/exact-sdk-direct-dso-47637274452.json >> /dev/ttyS0 2>&1'
    if gtk_control:
        verify+=(
            " && runuser -u milkqa -- /usr/bin/env -i PATH=/usr/bin:/bin HOME=/home/milkqa LANG=C.UTF-8 "
            "/usr/bin/python3 -I /opt/probe_guest_gtk_pdf.py --with-display >> /dev/ttyS0 2>&1")
    data={'hostname':'milkqa','users':[{'name':'milkqa','lock_passwd':True,'shell':'/usr/sbin/nologin'}],
          'ssh_pwauth':False,'disable_root':True,'ssh_deletekeys':True,'write_files':files,
          'runcmd':[['mkdir','-m','0755','/mnt/milkqa-seed'],
                    ['mount','-o','ro,nodev,nosuid,noexec','/dev/disk/by-label/MILKQA','/mnt/milkqa-seed'],
                    ['sh','-c',shell+' && '+verify+'; rc=$?; echo MILKUP_GUEST_APT_COMPLETED '+nonce+' "$rc" >> /dev/ttyS0; exit "$rc"'],
                    ['umount','/mnt/milkqa-seed'],['systemctl','poweroff','--no-block']]}
    (work/'seed/user-data').write_text('#cloud-config\n'+json.dumps(data,indent=2)+'\n')
    (work/'seed/meta-data').write_text('instance-id: milkqa-'+nonce+'\nlocal-hostname: milkqa\n')
    (work/'seed/network-config').write_text('version: 2\nethernets: {}\n')

if __name__=='__main__':
    parser=argparse.ArgumentParser();parser.add_argument('work',type=Path);parser.add_argument('nonce')
    parser.add_argument('--gtk-control',action='store_true')
    arg=parser.parse_args();make(arg.work,arg.nonce,arg.gtk_control)
