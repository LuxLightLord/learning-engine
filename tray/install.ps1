# Installs the Learning Engine tray on this machine (Archive/desktop-app-plan.md step 6.7). Run once per machine:
#   powershell -ExecutionPolicy Bypass -File tray\install.ps1
# Creates the Start menu shortcut "Learning Engine (start)" (starts the tray if needed + opens the app window) and the
# Startup shortcut "Learning Engine" ("Starta med Windows", on by default; the tray's menu toggles it later).
$ErrorActionPreference = 'Stop'
$here = $PSScriptRoot
$vbs = Join-Path $here 'tray.vbs'
$ico = Join-Path $here 'icon.ico'
$settingsFile = Join-Path $here 'settings.json'
$wsh = New-Object -ComObject WScript.Shell

function New-TrayShortcut([string]$path, [string]$arguments) {
	$sc = $wsh.CreateShortcut($path)
	$sc.TargetPath = Join-Path $env:WINDIR 'System32\wscript.exe'
	$sc.Arguments = '"' + $vbs + '" ' + $arguments
	$sc.WorkingDirectory = $here
	if (Test-Path $ico) { $sc.IconLocation = $ico }
	$sc.Description = 'Learning Engine'
	$sc.Save()
	Write-Output "Created $path"
}

$startMenu = Join-Path ([Environment]::GetFolderPath('Programs')) 'Learning Engine (start).lnk'
New-TrayShortcut $startMenu '-Open'

# "Starta med Windows": on unless this machine's settings say off.
$auto = $true
if (Test-Path $settingsFile) {
	try { $j = Get-Content -LiteralPath $settingsFile -Raw | ConvertFrom-Json; if ($null -ne $j.startWithWindows) { $auto = [bool]$j.startWithWindows } } catch { }
}
$startup = Join-Path ([Environment]::GetFolderPath('Startup')) 'Learning Engine.lnk'
if ($auto) {
	New-TrayShortcut $startup '-Autostart'
	if (-not (Test-Path $settingsFile)) { (@{ devMode = $false; startWithWindows = $true } | ConvertTo-Json) | Set-Content -LiteralPath $settingsFile -Encoding UTF8 }
} else {
	Write-Output 'Starta med Windows is off in tray\settings.json: no Startup shortcut.'
}
Write-Output 'Done. Start it from the Start menu: "Learning Engine (start)".'
