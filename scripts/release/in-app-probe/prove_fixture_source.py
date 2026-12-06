"""Validate exact checkout identity and scratch-only overlay scope after preparation."""
import argparse
import hashlib
import json
import re
from pathlib import Path
from prepare_fixture_overlays import BASE, CHANNEL, FIXTURE, git

def sha(data):
    return hashlib.sha256(data).hexdigest()

def proof(checkout, manifest, phase):
    if manifest['productBaseSha'] != BASE or manifest['productionChannelChanged'] is not False:
        raise ValueError('Wrong overlay manifest identity')
    git_status = git(checkout,'status','--porcelain=v1','--untracked-files=all').strip()
    if git_status:
        raise ValueError('Refusing dirty exact product/fixture checkout')
    head=git(checkout,'rev-parse','HEAD').decode().strip()
    if not re.fullmatch('[a-f0-9]{40}',head):
        raise ValueError('Bad checkout SHA')
    if phase=='unmodified-beta10-base':
        if head!=BASE:
            raise ValueError('Wrong base SHA')
        if git(checkout,'ls-tree','HEAD',FIXTURE):
            raise ValueError('Stock build contains a fixture')
        changes={}
    else:
        ancestors=git(checkout,'show','-s','--format=%P','HEAD').decode().split()
        if ancestors!=[BASE]:
            raise ValueError('Overlay must be one single-parent scratch commit on exact base')
        expected=manifest['fixtureOverlays'][phase]
        changed=git(checkout,'diff-tree','--no-commit-id','-r','--name-only','HEAD').decode().splitlines()
        if set(changed)!=set(expected):
            raise ValueError('Unexpected test overlay paths')
        changes={file:sha(git(checkout,'show',head+':'+file)) for file in changed}
        if changes!=expected:
            raise ValueError('Test overlay content hash mismatch')
        if phase=='version-only-beta11-target' and git(checkout,'ls-tree','HEAD',FIXTURE):
            raise ValueError('No instrumented test features in the target')
    config=git(checkout,'show',head+':'+CHANNEL)
    if sha(config)!=manifest['productionChannelSha256'] or json.loads(config)!={'channel':'beta','endpoints':[],'publicKey':None}:
        raise ValueError('Production update channel must remain completely unchanged')
    version=json.loads(git(checkout,'show',head+':package.json'))['version']
    if version!=('2.0.0-beta.11' if phase=='version-only-beta11-target' else '2.0.0-beta.10'):
        raise ValueError('Wrong version fixture')
    return {'phase':phase,'productBaseSha':BASE,'sourceSha':head,'version':version,'changes':changes,'productionChannelSha256':sha(config)}

if __name__=='__main__':
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('checkout',type=Path)
    parser.add_argument('overlay_manifest',type=Path)
    parser.add_argument('phase',choices=['unmodified-beta10-base','instrumented-beta10-client','version-only-beta11-target'])
    args=parser.parse_args()
    print(json.dumps(proof(args.checkout.resolve(strict=True),json.loads(args.overlay_manifest.read_text('utf-8-sig')),args.phase)))
