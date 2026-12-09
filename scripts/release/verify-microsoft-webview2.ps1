#requires -Version 7.4
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$RuntimePath,
    [string]$SignToolPath,
    [ValidateSet('offlineInstaller', 'embedBootstrapper')][string]$Mode = 'offlineInstaller'
)
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false

function Find-SignTool {
    if ($SignToolPath) { return (Get-Item -LiteralPath $SignToolPath).FullName }
    $sdk = Join-Path ([Environment]::GetFolderPath('ProgramFilesX86')) 'Windows Kits\10\bin'
    $versions = Get-ChildItem -Directory -LiteralPath $sdk |
        Where-Object Name -Match '^\d+\.\d+\.\d+\.\d+$' |
        Sort-Object { [version]$_.Name } -Descending
    foreach ($version in $versions) {
        $path = Join-Path $version.FullName 'x64\signtool.exe'
        if (Test-Path -LiteralPath $path -PathType Leaf) { return $path }
    }
    throw 'Windows SDK x64 SignTool is required'
}

function Invoke-TrustCheck([string[]]$Selection) {
    $lines = & $sdkTool verify /pa @Selection /v /tw $runtime.FullName 2>&1
    $code = $LASTEXITCODE
    [ordered]@{ exitCode = $code; output = @($lines | ForEach-Object { $_.ToString() }) }
}

function Read-PrimaryCms([IO.Stream]$Stream) {
    $reader = [IO.BinaryReader]::new($Stream, [Text.Encoding]::UTF8, $true)
    try {
        $Stream.Position = 0
        if ($reader.ReadUInt16() -ne 0x5a4d) { throw 'Missing DOS signature' }
        $Stream.Position = 0x3c
        $offset = $reader.ReadUInt32()
        $Stream.Position = $offset
        if ($reader.ReadUInt32() -ne 0x4550) { throw 'Missing PE signature' }
        $optional = $offset + 24
        $Stream.Position = $optional
        $directory = switch ($reader.ReadUInt16()) {
            0x10b { 96 }
            0x20b { 112 }
            default { throw 'Unknown PE optional header' }
        }
        $Stream.Position = $optional + $directory + 32
        [long]$certificateOffset = $reader.ReadUInt32()
        [long]$tableLength = $reader.ReadUInt32()
        if ($tableLength -lt 8 -or $tableLength -gt 32MB -or $certificateOffset + $tableLength -gt $Stream.Length) {
            throw 'Invalid embedded certificate table'
        }
        $Stream.Position = $certificateOffset
        $length = $reader.ReadUInt32()
        $revision = $reader.ReadUInt16()
        $kind = $reader.ReadUInt16()
        if ($length -le 8 -or [Math]::Ceiling($length / 8.0)*8 -ne $tableLength -or $revision -ne 512 -or $kind -ne 2) {
            throw 'Expected one aligned Authenticode WIN_CERTIFICATE'
        }
        $cms = [System.Security.Cryptography.Pkcs.SignedCms]::new()
        $cms.Decode($reader.ReadBytes($length - 8))
        if ($cms.SignerInfos.Count -ne 1 -or $cms.ContentInfo.ContentType.Value -ne '1.3.6.1.4.1.311.2.1.4') {
            throw 'Expected a single Authenticode primary signer'
        }
        return $cms
    } finally { $reader.Dispose() }
}

function Read-Timestamp($Signer) {
    $attributes = @($Signer.UnsignedAttributes | Where-Object { $_.Oid.Value -in @('1.3.6.1.4.1.311.3.3.1', '1.2.840.113549.1.9.16.2.14') })
    if ($attributes.Count -ne 1 -or $attributes[0].Values.Count -ne 1) { throw 'Expected one RFC 3161 timestamp' }
    $value = [ReadOnlyMemory[byte]]::new($attributes[0].Values[0].RawData)
    $token = $null
    $tsa = $null
    [int]$used = 0
    if (-not [System.Security.Cryptography.Pkcs.Rfc3161TimestampToken]::TryDecode($value, [ref]$token, [ref]$used) -or $used -ne $value.Length) {
        throw 'Invalid RFC 3161 token'
    }
    if ($token.TokenInfo.HashAlgorithmId.Value -cne '2.16.840.1.101.3.4.2.1' -or -not $token.VerifySignatureForSignerInfo($Signer, [ref]$tsa, $null)) {
        throw 'RFC 3161 SHA-256 imprint must bind to the primary signature'
    }
    [ordered]@{
        utc = $token.TokenInfo.Timestamp.UtcDateTime.ToString('o')
        imprintAlgorithm = 'SHA256'; boundToPrimary = $true
        tsa = $tsa.Subject; tsaCertificateSha256 = $tsa.GetCertHashString('SHA256')
    }
}

function Read-NestedSigners($Signer) {
    foreach ($attr in $Signer.UnsignedAttributes) {
        if ($attr.Oid.Value -ne '1.3.6.1.4.1.311.2.4.1') { continue }
        foreach ($v in $attr.Values) {
            $nested = [System.Security.Cryptography.Pkcs.SignedCms]::new()
            $nested.Decode($v.RawData)
            foreach ($entry in $nested.SignerInfos) {
                $cert = $entry.Certificate
                $timestampAttrs = @($entry.UnsignedAttributes | Where-Object { $_.Oid.Value -in @('1.3.6.1.4.1.311.3.3.1', '1.2.840.113549.1.9.16.2.14') })
                [ordered]@{
                    subject = $cert.Subject; issuer = $cert.Issuer; certificateSha256 = $cert.GetCertHashString('SHA256')
                    timestampPresent = ($entry.CounterSignerInfos.Count -gt 0 -or $timestampAttrs.Count -gt 0)
                }
                Read-NestedSigners $entry
            }
        }
    }
}

$result = [ordered]@{ schema = 1; verified = $false; stage = 'platform' }
$stream = $null
$exitCode = 1
try {
    if (-not $IsWindows) { throw 'Native Windows required' }
    $result.stage = 'input-pin'
    $pinFile = if ($Mode -eq 'embedBootstrapper') { 'windows-webview2-bootstrapper.json' } else { 'windows-webview2-runtime.json' }
    $result.mode = $Mode
    $pin = Get-Content -Raw -LiteralPath (Join-Path $PSScriptRoot $pinFile) | ConvertFrom-Json
    if ($pin.sha256 -cnotmatch '^[a-f0-9]{64}$' -or $pin.bytes -isnot [long] -and $pin.bytes -isnot [int] -or $pin.bytes -le 0 -or $pin.bytes -gt 512MB) {
        throw 'Invalid checked-in runtime pin'
    }
    $runtime = Get-Item -LiteralPath $RuntimePath
    if ($runtime -isnot [IO.FileInfo] -or $runtime.Attributes.HasFlag([IO.FileAttributes]::ReparsePoint)) { throw 'Expected a regular runtime file' }
    $stream = [IO.File]::Open($runtime.FullName, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::Read)
    $result.bytes = $stream.Length
    if ($stream.Length -ne $pin.bytes) { throw 'Runtime byte length differs from pin' }
    $result.sha256 = [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($stream)).ToLowerInvariant()
    if ($result.sha256 -cne $pin.sha256) { throw 'Runtime SHA-256 differs from pin' }
    $result.stage = 'sdk-tool'
    $sdkTool = Find-SignTool
    $tool = Get-Item -LiteralPath $sdkTool
    $toolSig = Get-AuthenticodeSignature -LiteralPath $sdkTool
    if ($tool.VersionInfo.OriginalFilename -ine 'signtool.exe' -or $toolSig.Status.ToString() -cne 'Valid' -or $toolSig.SignerCertificate.GetNameInfo('SimpleName', $false) -cne 'Microsoft Corporation') {
        throw 'Expected Microsoft-signed Windows SDK SignTool'
    }
    $result.signToolSha256 = (Get-FileHash -LiteralPath $sdkTool -Algorithm SHA256).Hash.ToLowerInvariant()
    $result.stage = 'primary-signature'
    $auth = Get-AuthenticodeSignature -LiteralPath $runtime.FullName
    $cms = Read-PrimaryCms $stream
    $signer = $cms.SignerInfos[0]
    $cert = $signer.Certificate
    if ($auth.Status.ToString() -cne 'Valid' -or $auth.SignatureType.ToString() -cne 'Authenticode' -or
        $cert.GetNameInfo('SimpleName', $false) -cne 'Microsoft Corporation' -or $cert.Subject -notmatch '(?:^|,\s*)O=Microsoft Corporation(?:,|$)' -or
        $auth.SignerCertificate.GetCertHashString('SHA256') -cne $cert.GetCertHashString('SHA256') -or $signer.DigestAlgorithm.Value -cne '2.16.840.1.101.3.4.2.1') {
        throw 'A valid embedded Microsoft Corporation SHA-256 primary signature is required'
    }
    $result.primarySigner = $cert.Subject
    $result.primaryCertificateSha256 = $cert.GetCertHashString('SHA256')
    $result.primary = Invoke-TrustCheck @('/ds','0')
    if ($result.primary.exitCode -ne 0) { throw 'SDK primary signature or timestamp chain verification failed' }
    $result.stage = 'rfc3161'
    $result.timestamp = Read-Timestamp $signer
    if ($null -eq $auth.TimeStamperCertificate -or $auth.TimeStamperCertificate.GetCertHashString('SHA256') -cne $result.timestamp.tsaCertificateSha256) { throw 'Windows timestamp signer differs from the bound RFC 3161 token' }
    $result.stage = 'all-signatures'
    $nested = @(Read-NestedSigners $signer)
    for ($i = 0; $i -lt $nested.Count; $i++) {
        $nested[$i].sdk = Invoke-TrustCheck @('/ds', ($i+1).ToString())
    }
    $result.additionalSignatures = $nested
    $result.all = Invoke-TrustCheck @('/all')
    $result.allSignaturesVerified = ($result.all.exitCode -eq 0)
    if (-not $result.allSignaturesVerified) {
        # This is a counted, reported diagnostic on the pinned original. A different
        # failing nested certificate or an unexplained SDK failure is not accepted.
        $edgeBuild = $nested.Count -eq 1 -and $nested[0].certificateSha256 -ceq 'D2B9E4E6FE0BD353FCC1592FDEEC6254C9048DC5594A0DB6B9DB28F6E956F143' -and
            $nested[0].subject -ceq $nested[0].issuer -and -not $nested[0].timestampPresent -and
            $result.all.exitCode -in @(1,2) -and $nested[0].sdk.exitCode -eq $result.all.exitCode
        if (-not $edgeBuild) { throw 'Unexplained additional-signature failure' }
        $result.additionalDiagnostic = 'Pinned original has an additional self-signed, untimestamped EdgeBuild signature. See both SDK logs.'
    } elseif (@($nested | Where-Object { $_.sdk.exitCode -ne 0 }).Count) { throw 'Inconsistent SDK results across signatures' }
    $result.stage = 'complete'
    $result.verified = $true
    $exitCode = 0
} catch {
    $result.error = $_.Exception.Message
} finally {
    if ($null -ne $stream) { $stream.Dispose() }
}
$result | ConvertTo-Json -Depth 10 -Compress
exit $exitCode
