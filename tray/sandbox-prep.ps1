# Sandbox prep for the tray (Archive/desktop-app-plan.md step 7): Docker Desktop running (started if needed; it is left
# running afterwards) and the local Supabase started.
# Exit codes: 0 = Supabase was already running, 10 = this script started it, 1 = failed.
$ErrorActionPreference = 'Continue'
$root = Split-Path -Parent $PSScriptRoot
$supabase = Join-Path $root 'node_modules\supabase\dist\supabase.js'

function Find-Docker {
	$cmd = Get-Command docker -ErrorAction SilentlyContinue
	if ($cmd) { return $cmd.Source }
	foreach ($p in @("$env:LOCALAPPDATA\Programs\DockerDesktop\resources\bin\docker.exe", "$env:ProgramFiles\Docker\Docker\resources\bin\docker.exe")) {
		if (Test-Path $p) { return $p }
	}
	return $null
}

function Test-Docker($docker) {
	if (-not $docker) { return $false }
	& $docker info --format '{{.ServerVersion}}' *> $null
	return ($LASTEXITCODE -eq 0)
}

$docker = Find-Docker
if (-not (Test-Docker $docker)) {
	$desktop = @("$env:LOCALAPPDATA\Programs\DockerDesktop\Docker Desktop.exe", "$env:ProgramFiles\Docker\Docker\Docker Desktop.exe") | Where-Object { Test-Path $_ } | Select-Object -First 1
	if (-not $desktop) { Write-Output '[sandbox] Docker Desktop is not installed.'; exit 1 }
	Write-Output "[sandbox] Starting Docker Desktop ($desktop)..."
	Start-Process -FilePath $desktop
	$deadline = (Get-Date).AddSeconds(240)
	while (-not (Test-Docker (Find-Docker))) {
		if ((Get-Date) -gt $deadline) { Write-Output '[sandbox] Docker did not start within 4 min.'; exit 1 }
		Start-Sleep -Seconds 3
	}
	Write-Output '[sandbox] Docker is running.'
}

Set-Location $root
& node $supabase status *> $null
if ($LASTEXITCODE -eq 0) { Write-Output '[sandbox] The local Supabase is already running.'; exit 0 }
Write-Output '[sandbox] npx supabase start...'
& node $supabase start 2>&1 | ForEach-Object { "$_" }
if ($LASTEXITCODE -ne 0) { Write-Output "[sandbox] supabase start failed (exit code $LASTEXITCODE)."; exit 1 }
exit 10
