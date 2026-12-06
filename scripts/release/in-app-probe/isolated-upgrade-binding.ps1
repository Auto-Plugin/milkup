# Hosted in-app diagnostic only. No state or trust-store changes.
function Assert-IsolatedUpdaterRunner {
  if (!$IsWindows -or $env:GITHUB_ACTIONS -cne 'true' -or $env:RUNNER_OS -cne 'Windows' -or
      $env:RUNNER_ENVIRONMENT -cne 'github-hosted' -or $env:GITHUB_REPOSITORY -cne 'Auto-Plugin/milkup' -or
      $env:GITHUB_REF -cne 'refs/heads/v2' -or $env:GITHUB_EVENT_NAME -cne 'push' -or $env:GITHUB_RUN_ATTEMPT -cne '1' -or
      $env:GITHUB_WORKFLOW_REF -cne 'Auto-Plugin/milkup/.github/workflows/windows-v2-in-app-upgrade-probe.yml@refs/heads/v2' -or
      $env:GITHUB_SHA -cnotmatch '^[0-9a-f]{40}$' -or $env:GITHUB_RUN_ID -cnotmatch '^[1-9][0-9]{0,19}$' -or
      $env:MILKUP_WINDOWS_UPGRADE_BINDING_SHA256 -cnotmatch '^[0-9a-f]{64}$') { throw 'Exact hosted Milkup in-app diagnostic required' }
}
function Read-IsolatedUpdaterBinding([string]$File) {
  Assert-IsolatedUpdaterRunner
  $item=Get-Item -LiteralPath $File
  if ($item.PSIsContainer -or $item.Length -gt 4096 -or $item.Length -lt 1 -or
      ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
      (Get-FileHash -LiteralPath $item.FullName -Algorithm SHA256).Hash.ToLowerInvariant() -cne $env:MILKUP_WINDOWS_UPGRADE_BINDING_SHA256) {
    throw 'Exact bounded same-run binding file required'
  }
  $binding=Get-Content -LiteralPath $item.FullName -Raw | ConvertFrom-Json
  $schema=@('schema','scope','runId','probeSha','baseSha','targetSha','clientSha','baseVariant','targetVariant','baseInstallerSha256','targetInstallerSha256','targetBinarySha256','targetRawBinarySha256','clientBinarySha256')
  if ($binding.PSObject.Properties.Name.Count -ne $schema.Count -or @($schema | Where-Object {$_ -cnotin $binding.PSObject.Properties.Name}).Count) { throw 'Unknown binding shape' }
  if ($binding.schema -ne 3 -or $binding.scope -cne 'isolated-v2-loopback-win-upgrade' -or $binding.probeSha -cne $env:GITHUB_SHA -or
      $binding.runId -cne $env:GITHUB_RUN_ID -or $binding.baseSha -cne 'f356161af80534cb6ca8f2c18bcbc98d484757d5') { throw 'Binding source or run mismatch' }
  if ($binding.baseVariant -cnotin @('windows-standard','windows-offline') -or $binding.targetVariant -cne 'windows-standard') {throw 'Exact installed-base and standard target variants required'}
  foreach ($name in @('targetSha','clientSha')) {if ($binding.$name -cnotmatch '^[0-9a-f]{40}$' -or $binding.$name -ceq $binding.baseSha) {throw 'Exact overlay commit SHA required'}}
  if ($binding.targetSha -ceq $binding.clientSha) {throw 'Client and target must be different overlays'}
  foreach ($name in @('baseInstallerSha256','targetInstallerSha256','targetBinarySha256','targetRawBinarySha256','clientBinarySha256')) {
    if ($binding.$name -cnotmatch '^[0-9a-f]{64}$') {throw 'Suspicious empty artifact identity'}
  }
  if ($binding.baseInstallerSha256 -ceq $binding.targetInstallerSha256 -or $binding.clientBinarySha256 -ceq $binding.targetBinarySha256 -or $binding.targetRawBinarySha256 -ceq $binding.targetBinarySha256) {throw 'Upgrade input identities must differ'}
  return $binding
}
