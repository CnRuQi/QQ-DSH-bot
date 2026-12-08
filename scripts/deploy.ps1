<#
.SYNOPSIS
  QQ-DSH-bot Windows PowerShell thin wrapper delegating to scripts/deploy.py.

.DESCRIPTION
  Locates a working Python 3 interpreter (skipping WindowsApps stub) and passes
  all subcommands and arguments through to scripts/deploy.py:
    .\scripts\deploy.ps1 preflight
    .\scripts\deploy.ps1 bootstrap
    .\scripts\deploy.ps1 deploy --mode init
    .\scripts\deploy.ps1 deploy --mode update --dry-run
    .\scripts\deploy.ps1 napcat-login --wait
    .\scripts\deploy.ps1 verify
  PowerShell-style switch aliases are also supported:
    .\scripts\deploy.ps1 -DryRun -Mode update -Config config\deploy.config.json
#>

$ErrorActionPreference = "Stop"

function Resolve-PythonCommand {
  foreach ($cand in @("python", "py", "python3")) {
    $cmd = Get-Command $cand -ErrorAction SilentlyContinue
    if (-not $cmd) { continue }
    try {
      if ($cand -eq "py") {
        $null = & $cmd.Source -3 --version 2>&1
      } else {
        $null = & $cmd.Source --version 2>&1
      }
      if ($LASTEXITCODE -eq 0) {
        if ($cand -eq "py") {
          return @{ Exe = $cmd.Source; Prefix = @("-3", "-B") }
        }
        return @{ Exe = $cmd.Source; Prefix = @("-B") }
      }
    } catch {
      continue
    }
  }
  throw "No working Python 3 interpreter found in PATH. Please install Python 3 first."
}

$py = Resolve-PythonCommand
$deployPy = Join-Path $PSScriptRoot "deploy.py"

$knownSubs = @("preflight", "bootstrap", "deploy", "napcat-login", "verify", "-h", "--help")
$passArgs = New-Object System.Collections.Generic.List[string]

$raw = @($args)
if ($raw.Count -eq 0) {
  $passArgs.Add("deploy")
} else {
  $first = [string]$raw[0]
  $startIdx = 0
  if ($knownSubs -contains $first) {
    $passArgs.Add($first)
    $startIdx = 1
  } else {
    $passArgs.Add("deploy")
  }

  for ($i = $startIdx; $i -lt $raw.Count; $i++) {
    $tok = [string]$raw[$i]
    switch ($tok) {
      "-DryRun"       { $passArgs.Add("--dry-run") }
      "-SkipRestart"  { $passArgs.Add("--skip-restart") }
      "-SkipTests"    { $passArgs.Add("--skip-tests") }
      "-SyncStickers" { $passArgs.Add("--sync-stickers") }
      "-KeepPersona"  { $passArgs.Add("--keep-persona") }
      "-Offline"      { $passArgs.Add("--offline") }
      "-Wait"         { $passArgs.Add("--wait") }
      "-CheckVision"  { $passArgs.Add("--check-vision") }
      "-CheckProbes"  { $passArgs.Add("--check-probes") }
      "-SkipNapcat"   { $passArgs.Add("--skip-napcat") }
      "-SkipDocker"   { $passArgs.Add("--skip-docker") }
      "-Mode"         { $passArgs.Add("--mode") }
      "-Config"       { $passArgs.Add("--config") }
      "-OutputDir"    { $passArgs.Add("--output-dir") }
      "-Timeout"      { $passArgs.Add("--timeout") }
      "-Interval"     { $passArgs.Add("--interval") }
      default         { $passArgs.Add($tok) }
    }
  }
}

$finalArgs = New-Object System.Collections.Generic.List[string]
foreach ($p in $py.Prefix) { $finalArgs.Add([string]$p) }
$finalArgs.Add($deployPy)
foreach ($a in $passArgs) { $finalArgs.Add([string]$a) }

& $py.Exe @($finalArgs.ToArray())
exit $LASTEXITCODE
