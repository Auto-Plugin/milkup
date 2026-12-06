"""Admit an offline Ubuntu guest apt transaction without broadening trust."""
import re

NAME=r'[a-z0-9][a-z0-9+.-]*(?::[a-z0-9]+)?'
VERSION=r'[A-Za-z0-9:~+.-]+'
SUMMARY=re.compile(r'([0-9]+) upgraded, ([0-9]+) newly installed, ([0-9]+) to remove and ([0-9]+) not upgraded\.')
INSTALL=re.compile(fr'Inst ({NAME})(?: \[({VERSION})\])? \(({VERSION})(?: [^\r\n]*)?\)(?: \[[a-z0-9+:. -]{{0,600}}\]){{0,24}}')
CONFIG=re.compile(fr'Conf ({NAME}) \(({VERSION})(?: [^\r\n]*)?\)(?: \[[a-z0-9+:. -]{{0,600}}\]){{0,24}}')

def require(ok,message):
    if not ok:
        raise ValueError(message)

def admit_apt_transaction(text,approved,current,compare):
    require(isinstance(text,str) and len(text.encode())<=512*1024,'Unexpected apt report size')
    declared=[SUMMARY.fullmatch(line) for line in text.splitlines() if SUMMARY.fullmatch(line)]
    require(len(declared)==1 and declared[0][3]=='0','Unexpected apt transaction summary or removals')
    inst={}
    conf={}
    for line in text.splitlines():
        require(not line.startswith(('Remv ','Purg ','E:','W: The following packages will be DOWNGRADED')),
                'Disallowed change in guest APT')
        if line.startswith('Inst '):
            v=INSTALL.fullmatch(line)
            require(v,'Malformed apt install line')
            name,previous,version=v.groups()
            require(name in approved and approved[name]==version and name not in inst,
                    'Unapproved or changed guest package version')
            require(current.get(name)==previous,'Guest installed package/version inaccurate')
            require(previous is None or compare(previous,version)<=0,'Package downgrade not admitted')
            inst[name]=version
        elif line.startswith('Conf '):
            v=CONFIG.fullmatch(line)
            require(v,'Malformed apt configure line')
            name,version=v.groups()
            require(name not in conf,'Repeated config row')
            conf[name]=version
    require(len(inst)==int(declared[0][1])+int(declared[0][2]) and inst==conf,
            'Incomplete install/config closure in simulation')
    return dict(scope='approved-offline-package-simulation-only',packages=inst,realGuestMutation=False)
