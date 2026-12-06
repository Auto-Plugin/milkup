"""Stage inspectable Milkup updater test overlays; never modifies checkout, builds or launches."""
import argparse
import hashlib
import json
import re
import subprocess
from pathlib import Path, PurePosixPath

BASE = 'f356161af80534cb6ca8f2c18bcbc98d484757d5'
HISTORICAL = 'c1bbaf64ca33cde740818be0684d74ece2d9c02d'
BASE_VERSION = '2.0.0-beta.10'
NEXT_VERSION = '2.0.0-beta.11'
CHANNEL = 'release/update-channel.json'
CARGO = 'apps/desktop/src-tauri/Cargo.toml'
LOCK = 'apps/desktop/src-tauri/Cargo.lock'
UPDATES = 'apps/desktop/src-tauri/src/updates.rs'
FIXTURE = 'apps/desktop/src-tauri/src/updates_ci_fixture.rs'
EXPECTED_CHANNEL = {'channel':'beta','endpoints':[],'publicKey':None}

def instance(data, old, new):
    """Make exactly one reviewed substitution, with no fallback."""
    old, new = old.encode(), new.encode()
    if data.count(old) != 1:
        raise ValueError(f'Unexpected source for substitution: {old!r}')
    return data.replace(old, new, 1)

def git(repository, *args):
    return subprocess.check_output(['git', '-C', str(repository), *args], timeout=30)

def read(repository, ref, relative):
    file = PurePosixPath(relative)
    if file.is_absolute() or '..' in file.parts or ref not in (BASE, HISTORICAL):
        raise ValueError('Unexpected path or Git identity')
    data = git(repository, 'show', f'{ref}:{relative}')
    if not data or len(data) > 2 * 1024 * 1024:
        raise ValueError('Wrong isolated source file size')
    return data

def local_lock(data, *, add_reqwest=False, bump=False):
    groups = data.decode().split('[[package]]')
    chosen = [i for i,s in enumerate(groups) if '\nname = "milkup-desktop"\n' in s]
    if len(chosen)!=1:
        raise ValueError('Local Cargo.lock table is ambiguous')
    i=chosen[0]
    entry=groups[i].encode()
    if add_reqwest:
        entry=instance(entry,' "milkup-mermaid-engine",\n "semver",',' "milkup-mermaid-engine",\n "reqwest",\n "semver",')
    if bump:
        entry=instance(entry,f'\nversion = "{BASE_VERSION}"\n',f'\nversion = "{NEXT_VERSION}"\n')
    groups[i]=entry.decode()
    return '[[package]]'.join(groups).encode()

def prepare(repository, destination):
    repository=repository.resolve(strict=True)
    destination=destination.resolve()
    if destination.exists() or destination.is_relative_to(repository):
        raise ValueError('Destination must be new and outside the real checkout')
    config=read(repository,BASE,CHANNEL)
    if json.loads(config)!=EXPECTED_CHANNEL:
        raise ValueError('Original production channel does not match the empty beta channel')
    native_base=read(repository,BASE,UPDATES)
    native_historical=read(repository,HISTORICAL,UPDATES)
    # Reviewed by comparing the exact product and historical upstream blobs. The
    # old app overlay is restricted to non-default fixture authority and trust.
    native_historical=instance(native_historical,
        '.no_proxy()\n                .add_root_certificate(fixture_certificate.clone());',
        '.no_proxy()\n                .redirect(reqwest::redirect::Policy::none())\n                .tls_certs_only([fixture_certificate.clone()]);')
    native_historical=instance(native_historical,
        '    let observation = policy::Observation::from_update(&update)?;',
        '''    #[cfg(feature = "ci-update-fixture")]
    ci_fixture::get()?.assert_artifact_url(&update.download_url)?;
    let observation = policy::Observation::from_update(&update)?;''')
    fixture=read(repository,HISTORICAL,FIXTURE)
    fixture=instance(fixture,'impl Fixture {','''impl Fixture {
    pub fn assert_artifact_url(&self, url: &tauri::Url) -> Result<(), String> {
        let manifest = tauri::Url::parse(&self.channel.endpoints[0])
            .map_err(|_| "CI fixture manifest URL mismatch")?;
        let expected = manifest.join("/candidate.exe")
            .map_err(|_| "CI fixture artifact URL mismatch")?;
        if url != &expected {
            return Err("CI artifact must be the exact owned HTTPS loopback candidate".into());
        }
        Ok(())
    }''')
    fixture=instance(fixture,
        '|| std::env::var("GITHUB_REPOSITORY").as_deref() != Ok("Auto-Plugin/milkup")',
        '''|| std::env::var("GITHUB_REPOSITORY").as_deref() != Ok("Auto-Plugin/milkup")
                || std::env::var("GITHUB_REF").as_deref() != Ok("refs/heads/v2")''')
    cargo=read(repository,HISTORICAL,CARGO)
    stock_cargo=read(repository,BASE,CARGO)
    removals=(b'# Explicit, non-distributable CI build only. Normal packages cannot read the fixture.\n'
        b'[features]\nci-update-fixture = ["dep:reqwest"]\n\n',
        b'reqwest = { version = "0.13", default-features = false, optional = true }\n')
    original=cargo
    for line in removals:
        if original.count(line)!=1:
            raise ValueError('Unexpected historic Cargo.toml feature')
        original=original.replace(line,b'',1)
    if original!=stock_cargo or b'ci-update-fixture' in native_base:
        raise ValueError('Cargo overlay includes unrelated differences or source changed')
    lock=read(repository,BASE,LOCK)
    client={CARGO:cargo,LOCK:local_lock(lock,add_reqwest=True),UPDATES:native_historical,FIXTURE:fixture}
    if client[LOCK]!=read(repository,HISTORICAL,LOCK):
        raise ValueError('Fixture lock dependency graph changed unexpectedly')
    bump={CARGO:instance(stock_cargo,f'\nversion = "{BASE_VERSION}"\n',f'\nversion = "{NEXT_VERSION}"\n'),
          LOCK:local_lock(lock,bump=True)}
    pathlist=git(repository,'ls-tree','-r','--name-only',BASE).decode().splitlines()
    packages=['package.json',*[p for p in pathlist if re.fullmatch(
        r'(apps|packages|tests)/(?!plugin-sdk/)[^/]+/package\.json',p)]]
    if len(packages)!=14:
        raise ValueError('Unexpected version-only workspace coverage')
    for file in packages:
        data=read(repository,BASE,file)
        updated=instance(data,f'"version": "{BASE_VERSION}"',f'"version": "{NEXT_VERSION}"')
        assert json.loads(updated)==dict(json.loads(data),version=NEXT_VERSION)
        bump[file]=updated
    phases={'instrumented-beta10-client':client,'version-only-beta11-target':bump}
    destination.mkdir()
    report={'status':'prepared-not-built-not-installed','productBaseSha':BASE,
        'historicalFixtureRecipeSha':HISTORICAL,'productionChannelSha256':hashlib.sha256(config).hexdigest(),
        'productionChannelChanged':False,'fixtureOverlays':{}}
    for phase,files in phases.items():
        info={}
        for relative,data in files.items():
            target=destination/phase/relative
            target.parent.mkdir(parents=True,exist_ok=True)
            with target.open('xb') as stream:
                stream.write(data)
            info[relative]=hashlib.sha256(data).hexdigest()
        report['fixtureOverlays'][phase]=info
    (destination/'overlay-manifest.json').write_text(json.dumps(report,indent=2)+'\n',encoding='utf-8')
    return report

if __name__=='__main__':
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('repo',type=Path)
    parser.add_argument('new_scratch_output',type=Path)
    args=parser.parse_args()
    print(json.dumps(prepare(args.repo,args.new_scratch_output),indent=2))
