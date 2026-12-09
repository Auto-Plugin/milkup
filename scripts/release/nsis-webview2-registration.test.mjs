import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'

const template = await readFile(
  new URL('../../apps/desktop/src-tauri/nsis/installer.nsi', import.meta.url),
  'utf8',
)
const body = (name) => template.split('Function ' + name + '\n')[1].split('\nFunctionEnd')[0]
const validate = body('ValidateWebView2Version')
const reader = body('ReadWebView2Version')
const lookup = body('GetWebView2Version')
const section = template.split('\nSection WebView2\n')[1].split('\nSectionEnd')[0]

// Interpret only the string validator's actual NSIS instructions. No executable or registry calls.
function runValidator(input, program = validate, registryRead) {
  const lines = program
    .split('\n')
    .map((line) => line.split(';')[0].trim())
    .filter(Boolean)
  const regs = { $4: input }
  const value = (arg) => (arg?.startsWith('$') ? regs[arg] : arg?.replace(/^"|"$/g, ''))
  for (let pc = 0, steps = 0; pc < lines.length; pc++) {
    assert(++steps < 50000, 'unterminated validator')
    const [op, ...args] = lines[pc].split(/\s+/)
    const [a, b, c, d] = args
    let target
    if (op.endsWith(':')) continue
    switch (op) {
      case 'StrCpy':
        regs[a] = c === undefined ? value(b) : value(b).slice(+value(d), +value(d) + +value(c))
        break
      case 'IntOp':
        assert(['+', '*'].includes(c))
        regs[a] = String(
          c === '+' ? Number(value(b)) + Number(value(d)) : Number(value(b)) * Number(value(d)),
        )
        break
      case 'StrLen':
        regs[a] = String(value(b).length)
        break
      case 'Return':
        return regs.$4
      case 'Call':
        assert.equal(a, 'ValidateWebView2Version')
        regs.$4 = runValidator(regs.$4)
        break
      case 'System::Call':
        if (lines[pc].includes('shlwapi::StrSpnW')) {
          assert.equal(lines[pc], 'System::Call \'shlwapi::StrSpnW(w r4, w "0123456789.") i.r1\'')
          regs.$1 = String(/^[0-9.]*/.exec(regs.$4)[0].length)
        } else {
          assert(lines[pc].includes('advapi32::RegGetValueW'))
          Object.assign(regs, registryRead)
        }
        break
      case 'StrCmp':
        target = value(a) === value(b) ? c : d
        break
      case 'Goto':
        target = a
        break
      default:
        assert.fail('Unexpected validator instruction: ' + lines[pc])
    }
    if (target && target !== '0') {
      pc = lines.indexOf(target + ':')
      assert.notEqual(pc, -1, 'unknown jump ' + target)
    }
  }
  return regs.$4
}

test('actual NSIS validator requires four nonempty decimal components and a nonzero digit', () => {
  for (const input of [
    '',
    '0',
    '1',
    '1.2.3',
    '1.2.3.4.5',
    '0.0.0.0',
    '00.000.00.000',
    '1..2.3',
    '.1.2.3',
    '1.2.3.',
    ' 1.2.3.4',
    '1.2.3.4 ',
    '-1.2.3.4',
    '1.2.a.4',
    '1.2.3.4beta',
    '0x1.2.3.4',
    '１.２.３.４',
  ]) {
    assert.equal(runValidator(input), '', input)
  }
  for (const input of ['0.0.0.1', '1.0.0.0', '00.001.0.0', '149.0.4022.69']) {
    assert.equal(runValidator(input), input)
  }
})

test('a failed, mistyped or truncated read cannot yield a usable registration', () => {
  const raw = { $0: '0', $2: '1', $3: '16', $4: '1.2.3.4' }
  assert.equal(runValidator('', reader, raw), '1.2.3.4')
  for (const patch of [
    { $0: '2' },
    { $0: '5' },
    { $0: '234' },
    { $2: '2' },
    { $2: '4' },
    { $3: '14' },
    { $3: '20' },
    { $4: '0.0.0.0' },
    { $4: 'corrupt' },
  ]) {
    assert.equal(runValidator('', reader, { ...raw, ...patch }), '')
  }
})

test('machine and user share an atomic, type- and byte-count-checked read', () => {
  assert.match(
    reader,
    /RegGetValueW\(p r0, w "SOFTWARE\\Microsoft\\EdgeUpdate\\Clients\\\$\{WEBVIEW2APPGUID\}", w "pv", i r1, \*i \.r2, w \.r4, \*i \$\{WEBVIEW2_PV_BYTES\} r3\) i\.r0/,
  )
  assert.match(reader, /StrCmp \$0 0 0 invalid_registration\s+StrCmp \$2 1 0 invalid_registration/)
  assert.match(
    reader,
    /StrLen \$5 \$4\s+IntOp \$5 \$5 \+ 1\s+IntOp \$5 \$5 \* 2\s+StrCmp \$5 \$3 0 invalid_registration\s+Call ValidateWebView2Version/,
  )
  assert.match(reader, /invalid_registration:\s+StrCpy \$4 ""/)
  assert.match(
    lookup,
    /StrCpy \$0 0x80000002[^\n]*\n\s*StrCpy \$1 0x10020002[^\n]*\n\s*Call ReadWebView2Version\s+StrCmp \$4 "" 0 lookup_done\s+StrCpy \$0 0x80000001/,
  )
  assert.match(lookup, /StrCpy \$1 0x10000002/)
  assert.equal((lookup.match(/StrCpy \$1 0x10010002/g) || []).length, 2)
  assert.match(lookup, /Call ReadWebView2Version\s+lookup_done:/)
  const pushed = [...lookup.matchAll(/^\s*Push (\$\d+)$/gm)].map((m) => m[1])
  const popped = [...lookup.matchAll(/^\s*Pop (\$\d+)$/gm)].map((m) => m[1])
  assert.deepEqual(pushed, ['$0', '$1', '$2', '$3', '$5'])
  assert.deepEqual(popped, pushed.reverse())
})

test('first install checks extraction, then launch, child result and fresh registration in order', () => {
  assert.match(
    section,
    /^\s*Call GetWebView2Version\s+\$\{If\} \$4 == ""[\s\S]*?\$\{If\} \$UpdateMode <> 1/,
  )
  for (const mode of ['embedBootstrapper', 'offlineInstaller']) {
    const block = section
      .split('!if "${INSTALLWEBVIEW2MODE}" == "' + mode + '"')[1]
      .split('!endif')[0]
    assert.match(
      block,
      /ClearErrors\s+File [^\n]+\n\s*\$\{If\} \$\{Errors\}\s+Abort "[^"]+"\s+\$\{EndIf\}[\s\S]*?Goto install_webview2/,
    )
  }
  assert.match(
    section,
    /ClearErrors\s+ExecWait [^\n]+\n\s*\$\{If\} \$\{Errors\}\s+DetailPrint [^\n]+\n\s*Abort [^\n]+\n\s*\$\{ElseIf\} \$1 = 0\s+Call GetWebView2Version\s+\$\{If\} \$4 == ""\s+Abort "[^"]+"\s+\$\{EndIf\}\s+DetailPrint "\$\(webview2InstallSuccess\)"/,
  )
  assert.match(template, /webview2_done:[\s\S]*?\nSectionEnd\s+Section Install/)
})
