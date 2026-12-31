[CmdletBinding(PositionalBinding = $false)]
param(
  [ValidateSet('Install', 'Uninstall')][string]$Mode = 'Install',
  [Parameter(ValueFromRemainingArguments = $true)][string[]]$Arguments
)
$ErrorActionPreference = 'Stop'

$candidates = @()
$nodeCmd = Get-Command node -CommandType Application -ErrorAction SilentlyContinue
if ($nodeCmd) { $candidates += $nodeCmd.Source }
$appData = if ($env:APPDATA) { $env:APPDATA } else { Join-Path $env:USERPROFILE 'AppData\Roaming' }
$candidates += (Join-Path $appData 'Antigravity\bin\agy-node.cmd')

$runtime = $null
foreach ($candidate in $candidates) {
  if (-not (Test-Path -LiteralPath $candidate)) { continue }
  $ver = & $candidate --version 2>$null
  if ($LASTEXITCODE -eq 0 -and "$ver".Trim() -match '^v(\d+)\.(\d+)\.\d+') {
    $major = [int]$Matches[1]
    $minor = [int]$Matches[2]
    if ($major -gt 22 -or ($major -eq 22 -and $minor -ge 13)) {
      $runtime = $candidate
      break
    }
  }
}

if (-not $runtime) {
  throw 'Node.js 22.13+ not found. Please install Node.js 22.13+ or launch Antigravity first.'
}

$script = if ($Mode -eq 'Uninstall') { 'scripts\uninstall.mjs' } else { 'scripts\install.mjs' }
$scriptPath = Join-Path $PSScriptRoot $script
& $runtime $scriptPath @Arguments
exit $LASTEXITCODE
