"""Static package mapping for a future exact disconnected guest, no runtime load."""
from pathlib import Path
import json
import sys
from object_compile_probe import load_module
from sdk_dso_closure import closure
from sdk_dso_package_owners import disk_identity, owners, require

SEED_SHA='7fd2096073c19ae30dce2ea1fbd54218bec1efcab72b5453f86e9fbadeffe77e'
HERE=Path(__file__).resolve().parent

def after(m,ns,build,source,certificate):
    seed=HERE/'exact-sdk-direct-dso-47637274452.json'
    require(disk_identity(seed)==SEED_SHA,'Exact predecessor direct-operand data changed')
    r=json.loads(seed.read_text())
    require(r['sdkPlanSha']=='0efaa1955d3383eb9c3dca71ab0c0857ab4a9c892647cf886aac675ed311143c'
            and len(r['rows'])==57 and r['runId']==47637274452,'Unexpected SDK root evidence')
    m.PHASE='signed-sdk-static-guest-needed-planning'
    def metadata(p):
        return ns.call(['/usr/bin/readelf','-d','/'+str(p.relative_to(ns.sdk))],
                       'guest-dynamic-'+disk_identity(p)[:18],20)
    plan=closure(ns.sdk,r['rows'],metadata)
    m.emit(stage='static-needed-candidates',files=len(plan['files']),missing=plan['missing'],
           ambiguous=plan['ambiguous'],embeddedRpathsUnresolved=plan['embeddedRpathsUnresolved'],
           runtimeResolved=False)
    found,missing=owners(ns.sdk.parent/'packages',app.lock(),[v['sdkRealPath'] for v in plan['files']])
    names=sorted({(v['package']['name'],v['package']['version']) for v in found.values()})
    report={**plan,'archiveOwners':found,'unresolvedOwners':missing,'sdkRootSetSha256':SEED_SHA,
            'systemPackageCandidates':names,'guestInstalled':False,'nativePdfTested':False}
    dest=ns.execution/'guest-runtime-package-plan.json'
    dest.write_text(json.dumps(report,sort_keys=True)+'\n')
    m.emit(status='mapped-static-runtime-package-candidates-only',ownedPaths=len(found),
           unresolvedOwners=missing,packageCandidates=names,receiptSha256=disk_identity(dest),
           guestInstalled=False,nativePdfTested=False)

if __name__=='__main__':
    require(len(sys.argv)==2,'Need new runner-owned work directory')
    app=load_module('milk_guest_package_preflight',HERE/'run-rebased-sdk.py')
    app.run(Path(sys.argv[1]),after_resource=after)
