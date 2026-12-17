# Removes the tray's shortcuts (Start menu + Startup) created by install.ps1. tray\settings.json and .logs\ are kept.
#   powershell -ExecutionPolicy Bypass -File tray\uninstall.ps1
foreach ($p in @(
		(Join-Path ([Environment]::GetFolderPath('Programs')) 'Learning Engine (start).lnk'),
		(Join-Path ([Environment]::GetFolderPath('Startup')) 'Learning Engine.lnk'))) {
	if (Test-Path -LiteralPath $p) { Remove-Item -LiteralPath $p -Force; Write-Output "Removed $p" }
}
Write-Output 'Done. Quit the tray from its menu (Avsluta) if it is running.'
