# Learning Engine tray (Archive/desktop-app-plan.md steps 6-7). Windows PowerShell 5.1, no installs.
# Start hidden via tray.vbs (or: powershell -WindowStyle Hidden -ExecutionPolicy Bypass -File tray.ps1).
#   -Autostart  start the Engine (the Startup shortcut)
#   -Open       start the Engine if needed and open the app window (the Start menu shortcut); if the tray already
#               runs, the running tray opens it
# The Engine folder is this script's parent folder, so the same script works on every machine.
param([switch]$Autostart, [switch]$Open)

$ErrorActionPreference = 'Continue'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Net.Http
# Must come before any control exists (errors in handlers are logged instead of a dialog).
[System.Windows.Forms.Application]::SetUnhandledExceptionMode([System.Windows.Forms.UnhandledExceptionMode]::CatchException)

$Root = Split-Path -Parent $PSScriptRoot
$LogDir = Join-Path $Root '.logs'
$SettingsFile = Join-Path $PSScriptRoot 'settings.json'
$SandboxEnvFile = Join-Path $Root '.env.sandbox'
$StartupLnk = Join-Path ([Environment]::GetFolderPath('Startup')) 'Learning Engine.lnk'
New-Item -ItemType Directory -Force -Path $LogDir | Out-Null

# ---------- one instance ----------
$createdNew = $false
$Mutex = New-Object System.Threading.Mutex($true, 'Local\LearningEngineTray', [ref]$createdNew)
$OpenSignal = New-Object System.Threading.EventWaitHandle($false, [System.Threading.EventResetMode]::AutoReset, 'Local\LearningEngineTray.Open')
if (-not $createdNew) {
	if ($Open) { [void]$OpenSignal.Set() }
	exit
}

# ---------- helpers ----------
Add-Type -ReferencedAssemblies System.Windows.Forms -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Windows.Forms;
/// Hidden top-level window: Windows logoff/shutdown (WM_QUERYENDSESSION) reaches the tray here.
public class EngineTrayWindow : NativeWindow {
	public event EventHandler EndSession;
	[DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern bool ShutdownBlockReasonCreate(IntPtr h, string reason);
	[DllImport("user32.dll")] static extern bool ShutdownBlockReasonDestroy(IntPtr h);
	bool ended;
	public EngineTrayWindow() { CreateHandle(new CreateParams()); }
	public void BlockShutdown(string reason) { ShutdownBlockReasonCreate(Handle, reason); }
	public void UnblockShutdown() { ShutdownBlockReasonDestroy(Handle); }
	protected override void WndProc(ref Message m) {
		if (m.Msg == 0x11) { // WM_QUERYENDSESSION
			if (!ended) { ended = true; if (EndSession != null) EndSession(this, EventArgs.Empty); }
			m.Result = (IntPtr)1;
			return;
		}
		base.WndProc(ref m);
	}
}
'@

function Read-EnvFile([string]$file) {
	$vals = @{}
	if (-not (Test-Path $file)) { return $vals }
	foreach ($line in Get-Content -LiteralPath $file) {
		if ($line -match '^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$') {
			$v = $Matches[2]
			if ($v.Length -ge 2 -and (($v.StartsWith('"') -and $v.EndsWith('"')) -or ($v.StartsWith("'") -and $v.EndsWith("'")))) { $v = $v.Substring(1, $v.Length - 2) }
			$vals[$Matches[1]] = $v
		}
	}
	return $vals
}

function Get-EnvInt($vals, [string]$key, [int]$default) {
	if ($vals.ContainsKey($key) -and $vals[$key] -match '^\d+$') { return [int]$vals[$key] }
	return $default
}

function Write-TrayLog([string]$log, [string]$text) {
	try { [System.IO.File]::AppendAllText($log, ('[tray] {0} {1}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $text) + "`r`n") } catch { }
}

function Move-Log([string]$log) {
	try { if (Test-Path $log) { Move-Item -LiteralPath $log -Destination "$log.1" -Force -ErrorAction Stop } } catch { }
}

function Load-Settings {
	$s = [ordered]@{ devMode = $false; startWithWindows = $true; openInBrowser = $true }
	if (Test-Path $SettingsFile) {
		try {
			$j = Get-Content -LiteralPath $SettingsFile -Raw | ConvertFrom-Json
			if ($null -ne $j.devMode) { $s.devMode = [bool]$j.devMode }
			if ($null -ne $j.startWithWindows) { $s.startWithWindows = [bool]$j.startWithWindows }
			if ($null -ne $j.openInBrowser) { $s.openInBrowser = [bool]$j.openInBrowser }
		} catch { }
	}
	return $s
}

function Save-Settings {
	try { ($Settings | ConvertTo-Json) | Set-Content -LiteralPath $SettingsFile -Encoding UTF8 } catch { }
}

function Test-Port([int]$port) {
	$c = New-Object System.Net.Sockets.TcpClient
	try {
		$t = $c.ConnectAsync('127.0.0.1', $port)
		return ($t.Wait(300) -and $c.Connected)
	} catch { return $false } finally { $c.Close() }
}

function Stop-Tree([int]$id) {
	if ($id -gt 0) { & taskkill.exe /PID $id /T /F *> $null }
}

$Wsh = New-Object -ComObject WScript.Shell

function New-Shortcut([string]$path, [string]$arguments) {
	$sc = $Wsh.CreateShortcut($path)
	$sc.TargetPath = Join-Path $env:WINDIR 'System32\wscript.exe'
	$sc.Arguments = '"' + (Join-Path $PSScriptRoot 'tray.vbs') + '" ' + $arguments
	$sc.WorkingDirectory = $PSScriptRoot
	$ico = Join-Path $PSScriptRoot 'icon.ico'
	if (Test-Path $ico) { $sc.IconLocation = $ico }
	$sc.Description = 'Learning Engine'
	$sc.Save()
}

# ---------- HTTP (async tasks, polled from the UI timer: no callbacks on other threads) ----------
$Handler = New-Object System.Net.Http.HttpClientHandler
$Handler.UseProxy = $false
$Http = New-Object System.Net.Http.HttpClient($Handler)
$Http.Timeout = [TimeSpan]::FromSeconds(1.5)

function Send-Shutdown($inst) {
	try {
		$req = New-Object System.Net.Http.HttpRequestMessage([System.Net.Http.HttpMethod]::Post, "http://127.0.0.1:$($inst.Port)/api/shutdown")
		$req.Headers.Add('X-Engine-Shutdown', '1')
		return $Http.SendAsync($req)
	} catch { return $null }
}

# ---------- Engine instances ----------
function New-Instance([string]$name, [bool]$sandbox, [string]$envFile, [string]$logName, [string]$appName) {
	$vals = Read-EnvFile $envFile
	return [pscustomobject]@{
		Name = $name; Sandbox = $sandbox; AppName = $appName
		Port = (Get-EnvInt $vals 'PORT' 5174); WebPort = (Get-EnvInt $vals 'WEB_PORT' 5173)
		Log = (Join-Path $LogDir $logName)
		State = 'Stopped'; Proc = $null; EnginePid = 0; Adopted = $false
		Health = $null; HealthTask = $null; LastHealthOk = [datetime]::MinValue
		StartedAt = [datetime]::MinValue; StoppedAt = [datetime]::MinValue; StopDeadline = [datetime]::MaxValue
		PendingOpen = $false; Error = $null
	}
}

$Settings = Load-Settings
$Main = New-Instance 'Engine' $false (Join-Path $Root '.env') 'engine.log' 'Learning Engine'
$Sb = New-Instance 'Sandbox' $true $SandboxEnvFile 'sandbox.log' 'Learning Engine SANDBOX'
$CodeChanged = $false

function Test-Alive($inst) {
	if ($inst.Proc) { return -not $inst.Proc.HasExited }
	if ($inst.EnginePid -gt 0) { return [bool](Get-Process -Id $inst.EnginePid -ErrorAction SilentlyContinue) }
	return $false
}

function Start-Hidden([string]$chain, [string]$log, [hashtable]$vars) {
	$saved = @{}
	foreach ($k in $vars.Keys) {
		$saved[$k] = [Environment]::GetEnvironmentVariable($k, 'Process')
		[Environment]::SetEnvironmentVariable($k, $vars[$k], 'Process')
	}
	try {
		$cmdArgs = '/d /s /c "(' + $chain + ') >> "' + $log + '" 2>&1"'
		$p = Start-Process -FilePath $env:ComSpec -ArgumentList $cmdArgs -WorkingDirectory $Root -WindowStyle Hidden -PassThru
		$null = $p.Handle # keeps ExitCode available after the exit
		return $p
	} finally {
		foreach ($k in $saved.Keys) { [Environment]::SetEnvironmentVariable($k, $saved[$k], 'Process') }
	}
}

function Show-Note([string]$text, [string]$kind = 'Info') {
	$Notify.ShowBalloonTip(6000, 'Learning Engine', $text, [System.Windows.Forms.ToolTipIcon]::$kind)
}

function Set-Error($inst, [string]$text) {
	$inst.State = 'Error'
	$inst.Error = $text
	$inst.Proc = $null
	$inst.EnginePid = 0
	$inst.Adopted = $false
	$inst.StoppedAt = Get-Date
	$inst.PendingOpen = $false
	Write-TrayLog $inst.Log "ERROR: $text"
	Show-Note $text 'Error'
}

function Start-Instance($inst) {
	if ($inst.State -in @('Starting', 'Running', 'Stopping')) { return }
	$inst.Error = $null
	$inst.Health = $null
	$inst.StartedAt = Get-Date
	if (Test-Port $inst.Port) {
		# Already running (started by hand or by an earlier tray): take it over.
		$inst.Adopted = $true
		$inst.Proc = $null
		$inst.State = 'Starting'
		return
	}
	if (Test-Port $inst.WebPort) {
		Set-Error $inst "$($inst.Name) kunde inte starta: port $($inst.WebPort) är upptagen."
		return
	}
	$mode = if ($Settings.devMode) { 'dev' } else { 'prod' }
	if (-not $inst.Sandbox) { Move-Log $inst.Log }
	Write-TrayLog $inst.Log "start ($mode, port $($inst.Port), web $($inst.WebPort))"
	$server = 'cd server && node --import tsx src/index.ts'
	if ($mode -eq 'prod') {
		$chain = "npm run web:build-if-changed && $server"
	} else {
		$chain = 'node node_modules\concurrently\dist\bin\index.js -k -n server,web "' + $server + '" "npm run dev -w web"'
	}
	$envName = if ($inst.Sandbox) { 'sandbox' } else { $null }
	$inst.Proc = Start-Hidden $chain $inst.Log @{ WEB_MODE = $mode; ENGINE_TRAY = '1'; ENGINE_ENV = $envName; NO_COLOR = '1' }
	$inst.Adopted = $false
	$inst.EnginePid = 0
	$inst.State = 'Starting'
}

function Stop-Instance($inst) {
	if ($inst.State -in @('Stopped', 'Error', 'Stopping')) { return }
	$inst.State = 'Stopping'
	$inst.PendingOpen = $false
	$inst.StopDeadline = (Get-Date).AddSeconds(15)
	[void](Send-Shutdown $inst)
}

function Finish-Stop($inst) {
	$inst.State = 'Stopped'
	$inst.Proc = $null
	$inst.EnginePid = 0
	$inst.Adopted = $false
	$inst.Health = $null
	$inst.StoppedAt = Get-Date
}

# Synchronous stop (Windows logoff/shutdown): shutdown request, wait at most 15 s, then kill.
function Stop-InstanceSync($inst) {
	if (-not ((Test-Alive $inst) -or (Test-Port $inst.Port))) { return }
	$t = Send-Shutdown $inst
	try { if ($t) { [void]$t.Wait(3000) } } catch { }
	$deadline = (Get-Date).AddSeconds(15)
	while ((Get-Date) -lt $deadline) {
		if ($inst.Proc -or $inst.EnginePid) { if (-not (Test-Alive $inst)) { break } }
		elseif (-not (Test-Port $inst.Port)) { break }
		Start-Sleep -Milliseconds 200
	}
	if ((Test-Alive $inst) -or (Test-Port $inst.Port)) {
		Write-TrayLog $inst.Log 'WARNING: the Engine did not stop within 15 s; killed (pending vault changes may not be pushed).'
		if ($inst.Proc) { Stop-Tree $inst.Proc.Id } elseif ($inst.EnginePid) { Stop-Tree $inst.EnginePid }
	}
	Finish-Stop $inst
}

function Poll-Health($inst) {
	$t = $inst.HealthTask
	if ($t -and $t.IsCompleted) {
		$inst.HealthTask = $null
		if ($t.Status -eq 'RanToCompletion') {
			try {
				$inst.Health = $t.Result | ConvertFrom-Json
				$inst.LastHealthOk = Get-Date
			} catch { $inst.Health = $null }
		} else { $inst.Health = $null }
	}
	if (-not $inst.HealthTask) {
		try { $inst.HealthTask = $Http.GetStringAsync("http://127.0.0.1:$($inst.Port)/api/health") } catch { }
	}
}

function Update-Instance($inst) {
	$h = $inst.Health
	$alive = Test-Alive $inst
	switch ($inst.State) {
		'Starting' {
			if ($h -and $h.ok) {
				if ($inst.Adopted -and $h.pid) { $inst.EnginePid = [int]$h.pid }
				if ($h.ready) {
					$inst.State = 'Running'
					if ($inst.Sandbox -eq $false) { Check-Code }
					if ($inst.PendingOpen) { $inst.PendingOpen = $false; Open-Window $inst }
				}
			} elseif (-not $inst.Adopted -and -not $alive) {
				Set-Error $inst "$($inst.Name) kunde inte starta (se logg)."
			} elseif ($inst.Adopted -and ((Get-Date) - $inst.StartedAt).TotalSeconds -gt 60) {
				Set-Error $inst "$($inst.Name): port $($inst.Port) är upptagen men svarar inte."
			}
		}
		'Running' {
			if (-not $h -and -not $alive) { Set-Error $inst "$($inst.Name) stoppade oväntat (se logg)." }
		}
		'Stopping' {
			# The Engine closes its port first and exits after the vault push: wait for the process, not the port.
			$gone = if ($inst.Proc -or $inst.EnginePid) { -not (Test-Alive $inst) } else { -not (Test-Port $inst.Port) }
			if ($gone) { Finish-Stop $inst }
			elseif ((Get-Date) -gt $inst.StopDeadline) {
				Write-TrayLog $inst.Log 'WARNING: the Engine did not stop within 15 s; killed (pending vault changes may not be pushed).'
				if ($inst.Proc) { Stop-Tree $inst.Proc.Id } elseif ($inst.EnginePid) { Stop-Tree $inst.EnginePid }
				Finish-Stop $inst
			}
		}
		default {
			# Stopped / Error: an Engine started outside the tray is taken over.
			if ($h -and $h.ready -and ((Get-Date) - $inst.StoppedAt).TotalSeconds -gt 5) {
				$inst.Adopted = $true
				$inst.Proc = $null
				$inst.EnginePid = [int]$h.pid
				$inst.Error = $null
				$inst.State = 'Running'
				if ($inst.Sandbox -eq $false) { Check-Code }
			}
		}
	}
}

# ---------- "Kod ändrad" ----------
function Check-Code {
	$h = $Main.Health
	$changed = $false
	if ($Main.State -eq 'Running' -and $h -and $h.codeVersion) {
		try {
			$cur = (& node (Join-Path $Root 'scripts\code-fingerprint.mjs') 2>$null | Out-String) | ConvertFrom-Json
			if ($cur.server -ne $h.codeVersion.server) { $changed = $true }
			# Dev mode: web changes reach the page through Vite's hot reload.
			if ($h.webMode -eq 'prod' -and $cur.web -ne $h.codeVersion.web) { $changed = $true }
		} catch { }
	}
	$script:CodeChanged = $changed
}

$Debounce = New-Object System.Windows.Forms.Timer
$Debounce.Interval = 2000
$Debounce.add_Tick({ $Debounce.Stop(); try { Check-Code; Update-Ui } catch { Write-TrayLog $Main.Log "ERROR (code check): $_" } })

$SyncCtl = New-Object System.Windows.Forms.Control
$null = $SyncCtl.Handle
$Watchers = @()
foreach ($w in @(
		@{ Path = 'server\src'; Filter = '*'; Sub = $true },
		@{ Path = 'web\src'; Filter = '*'; Sub = $true },
		@{ Path = 'web\public'; Filter = '*'; Sub = $true },
		@{ Path = 'web'; Filter = '*'; Sub = $false },
		@{ Path = '.'; Filter = 'package-lock.json'; Sub = $false })) {
	$dir = Join-Path $Root $w.Path
	if (-not (Test-Path $dir)) { continue }
	$fsw = New-Object System.IO.FileSystemWatcher($dir, $w.Filter)
	$fsw.IncludeSubdirectories = $w.Sub
	$fsw.SynchronizingObject = $SyncCtl
	$kick = { $Debounce.Stop(); $Debounce.Start() }
	$fsw.add_Changed($kick); $fsw.add_Created($kick); $fsw.add_Deleted($kick); $fsw.add_Renamed($kick)
	$fsw.EnableRaisingEvents = $true
	$Watchers += $fsw
}

# ---------- operations (step sequences, advanced by the timer) ----------
# A step: @{ Kind = 'start' | 'stop' | 'proc' | 'call'; Always = run even after a failed step; When = skip unless true }
$Ops = @{ main = $null; sandbox = $null }

function Start-Op([string]$lane, [object[]]$steps, [scriptblock]$onDone) {
	if ($Ops[$lane]) { return $false }
	$list = New-Object System.Collections.ArrayList
	foreach ($s in $steps) { [void]$list.Add($s) }
	$Ops[$lane] = @{ Steps = $list; Cur = $null; Ok = $true; OnDone = $onDone }
	$null = Step-Op $lane
	return $true
}

function Invoke-Step($s) {
	if (-not $s.Started) {
		$s.Started = $true
		# Steps get themselves as the argument (their data lives in the step: no closures, which can't see this script's scope).
		if ($s.When -and -not (& $s.When $s)) { return $true }
		switch ($s.Kind) {
			'start' { $null = Start-Instance $s.Inst }
			'stop' { $null = Stop-Instance $s.Inst }
			'proc' { Write-TrayLog $s.Log $s.Label; $s.P = Start-Hidden $s.Chain $s.Log @{ ENGINE_TRAY = '1'; NO_COLOR = '1' } }
			'call' { $null = & $s.Action $s; return $true }
		}
	}
	switch ($s.Kind) {
		'start' { if ($s.Inst.State -eq 'Running') { return $true }; if ($s.Inst.State -eq 'Error') { return $false } }
		'stop' { if ($s.Inst.State -in @('Stopped', 'Error')) { return $true } }
		'proc' {
			if (-not $s.P) { return $true }
			if ($s.P.HasExited) { $s.Code = $s.P.ExitCode; return ($s.OkCodes -contains $s.Code) }
		}
	}
	return $null
}

function Step-Op([string]$lane) {
	$op = $Ops[$lane]
	while ($op) {
		if (-not $op.Cur) {
			if ($op.Steps.Count -eq 0) {
				$Ops[$lane] = $null
				if ($op.OnDone) { $null = & $op.OnDone $op.Ok }
				return
			}
			$op.Cur = $op.Steps[0]
			$op.Steps.RemoveAt(0)
		}
		$r = Invoke-Step $op.Cur
		if ($null -eq $r) { return }
		$op.Cur = $null
		if (-not $r -and $op.Ok) {
			$op.Ok = $false
			$keep = New-Object System.Collections.ArrayList
			foreach ($s in $op.Steps) { if ($s.Always) { [void]$keep.Add($s) } }
			$op.Steps = $keep
		}
	}
}

function StartStep($inst) { @{ Kind = 'start'; Inst = $inst; Started = $false } }
function StopStep($inst) { @{ Kind = 'stop'; Inst = $inst; Started = $false } }
function ProcStep([string]$label, [string]$chain, [string]$log, [int[]]$okCodes = @(0)) {
	@{ Kind = 'proc'; Label = $label; Chain = $chain; Log = $log; OkCodes = $okCodes; Started = $false; P = $null; Code = $null }
}
function CallStep([scriptblock]$action) { @{ Kind = 'call'; Action = $action; Started = $false } }

function Restart-Main {
	$steps = @((StopStep $Main), (StartStep $Main))
	[void](Start-Op 'main' $steps { param($ok) $script:CodeChanged = $false })
}

# ---------- the app window ----------
function Find-AppShortcut([string]$appName) {
	foreach ($dir in @("$env:APPDATA\Microsoft\Windows\Start Menu\Programs", "$env:ProgramData\Microsoft\Windows\Start Menu\Programs", [Environment]::GetFolderPath('Desktop'))) {
		if (-not (Test-Path $dir)) { continue }
		foreach ($f in Get-ChildItem -LiteralPath $dir -Recurse -Filter "$appName.lnk" -ErrorAction SilentlyContinue) {
			try { if ($Wsh.CreateShortcut($f.FullName).Arguments -match '--app-id') { return $f.FullName } } catch { }
		}
	}
	return $null
}

function Find-Browser {
	foreach ($exe in @('chrome.exe', 'msedge.exe')) {
		foreach ($hive in @('HKCU:', 'HKLM:', 'HKLM:\SOFTWARE\WOW6432Node')) {
			$key = if ($hive -like '*WOW6432Node') { "$hive\Microsoft\Windows\CurrentVersion\App Paths\$exe" } else { "$hive\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\$exe" }
			try {
				$p = (Get-ItemProperty -LiteralPath $key -ErrorAction Stop).'(default)'
				if ($p -and (Test-Path $p)) { return $p }
			} catch { }
		}
	}
	return $null
}

# The default browser if the 'Öppna i webbläsare' setting is on; else the installed PWA (its shortcut),
# else Chrome/Edge --app, else the default browser.
function Open-Window($inst) {
	$url = "http://127.0.0.1:$($inst.WebPort)/"
	if ($Settings.openInBrowser) { Start-Process $url; return }
	$lnk = Find-AppShortcut $inst.AppName
	if ($lnk) { Start-Process -FilePath $lnk; return }
	$browser = Find-Browser
	if ($browser) { Start-Process -FilePath $browser -ArgumentList "--app=$url"; return }
	Start-Process $url
}

function Open-Main {
	if ($Main.State -eq 'Running') { Open-Window $Main; return }
	$Main.PendingOpen = $true
	if ($Main.State -in @('Stopped', 'Error') -and -not $Ops.main) { [void](Start-Op 'main' @((StartStep $Main)) $null); $Main.PendingOpen = $true }
}

# ---------- the sandbox (step 7) ----------
$SupabaseJs = 'node node_modules\supabase\dist\supabase.js'
$SbPrepChain = 'powershell -NoProfile -ExecutionPolicy Bypass -File "' + (Join-Path $PSScriptRoot 'sandbox-prep.ps1') + '"'

function Test-SandboxConfigured { Test-Path $SandboxEnvFile }

function Refresh-SandboxPorts {
	$vals = Read-EnvFile $SandboxEnvFile
	$Sb.Port = Get-EnvInt $vals 'PORT' 5184
	$Sb.WebPort = Get-EnvInt $vals 'WEB_PORT' 5183
}

function Start-Sandbox {
	Refresh-SandboxPorts
	Move-Log $Sb.Log
	$steps = @((ProcStep 'sandbox start: Docker + Supabase' $SbPrepChain $Sb.Log @(0, 10)), (StartStep $Sb))
	[void](Start-Op 'sandbox' $steps { param($ok) if (-not $ok -and $Sb.State -ne 'Error') { Show-Note 'Sandbox kunde inte starta (se logg).' 'Error' } })
}

function Stop-Sandbox {
	$steps = @((StopStep $Sb), (ProcStep 'sandbox stop: supabase stop' "$SupabaseJs stop" $Sb.Log))
	[void](Start-Op 'sandbox' $steps { param($ok) if (-not $ok) { Show-Note 'Sandbox: stopp misslyckades (se logg).' 'Error' } })
}

# Snapshot / Reset: stop the sandbox Engine if it runs, make sure Docker + Supabase run, run the command, notify,
# then start the Engine again if it ran, else stop Supabase again if this started it.
function Invoke-SandboxCommand([string]$label, [string]$npmArgs) {
	Refresh-SandboxPorts
	$wasRunning = $Sb.State -in @('Running', 'Starting')
	$prep = ProcStep 'sandbox: Docker + Supabase' $SbPrepChain $Sb.Log @(0, 10)
	$cmd = ProcStep "sandbox: npm run $npmArgs" "npm run $npmArgs" $Sb.Log
	$note = CallStep { param($s) if ($s.Cmd.Code -eq 0) { Show-Note "$($s.Label) klar." } else { Show-Note "$($s.Label) misslyckades (se logg)." 'Error' } }
	$note.Cmd = $cmd
	$note.Label = $label
	$note.Always = $true
	$restart = StartStep $Sb
	$restart.Always = $true
	$restart.WasRunning = $wasRunning
	$restart.When = { param($s) $s.WasRunning }
	$stopSupabase = ProcStep 'sandbox: supabase stop' "$SupabaseJs stop" $Sb.Log
	$stopSupabase.Always = $true
	$stopSupabase.WasRunning = $wasRunning
	$stopSupabase.Prep = $prep
	$stopSupabase.When = { param($s) (-not $s.WasRunning) -and $s.Prep.Code -eq 10 }
	$rotate = CallStep { param($s) Move-Log $Sb.Log }
	$steps = @()
	if ($wasRunning) { $steps += StopStep $Sb }
	$steps += @($rotate, $prep, $cmd, $note, $restart, $stopSupabase)
	[void](Start-Op 'sandbox' $steps $null)
}

function Get-ExpBranches {
	$vault = (Read-EnvFile $SandboxEnvFile)['VAULT_PATH']
	if (-not $vault -or -not (Test-Path $vault)) { return @() }
	$out = & git -C $vault branch --list 'exp/*' --format '%(refname:short)' 2>$null
	return @($out | Where-Object { $_ } | ForEach-Object { $_.Trim() })
}

# ---------- icons ----------
$IconCache = @{}
function Get-StatusIcon([string]$color, [bool]$dot) {
	$key = "$color|$dot"
	if ($IconCache.ContainsKey($key)) { return $IconCache[$key] }
	$bmp = New-Object System.Drawing.Bitmap 32, 32
	$g = [System.Drawing.Graphics]::FromImage($bmp)
	$g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
	$g.Clear([System.Drawing.Color]::Transparent)
	$dark = [System.Drawing.Color]::FromArgb(30, 31, 34)
	$g.FillEllipse((New-Object System.Drawing.SolidBrush([System.Drawing.ColorTranslator]::FromHtml($color))), 3, 3, 26, 26)
	$g.DrawEllipse((New-Object System.Drawing.Pen($dark, 2)), 3, 3, 26, 26)
	if ($dot) {
		$g.FillEllipse((New-Object System.Drawing.SolidBrush([System.Drawing.ColorTranslator]::FromHtml('#7aa2f7'))), 19, 0, 13, 13)
		$g.DrawEllipse((New-Object System.Drawing.Pen([System.Drawing.Color]::White, 2)), 19, 0, 13, 13)
	}
	$g.Dispose()
	$icon = [System.Drawing.Icon]::FromHandle($bmp.GetHicon())
	$IconCache[$key] = $icon
	return $icon
}

# ---------- the menu ----------
$Notify = New-Object System.Windows.Forms.NotifyIcon
$Menu = New-Object System.Windows.Forms.ContextMenuStrip

# onClick gets data as its argument (kept in the item's Tag; closures can't see this script's scope).
function Add-Item($parent, [string]$text, [scriptblock]$onClick, $data = $null) {
	$item = New-Object System.Windows.Forms.ToolStripMenuItem($text)
	if ($onClick) {
		$item.Tag = @{ Action = $onClick; Data = $data }
		$item.add_Click({
				try { $null = & $this.Tag.Action $this.Tag.Data; Update-Ui } catch { Write-TrayLog $Main.Log "ERROR (menu): $_" }
			})
	}
	if ($parent -is [System.Windows.Forms.ContextMenuStrip]) { [void]$parent.Items.Add($item) } else { [void]$parent.DropDownItems.Add($item) }
	return $item
}

$MiOpen = Add-Item $Menu 'Öppna' { Open-Main }
$MiOpen.Font = New-Object System.Drawing.Font($MiOpen.Font, [System.Drawing.FontStyle]::Bold)
$MiStart = Add-Item $Menu 'Starta' { [void](Start-Op 'main' @((StartStep $Main)) $null) }
$MiStop = Add-Item $Menu 'Stoppa' { [void](Start-Op 'main' @((StopStep $Main)) $null) }
$MiRestart = Add-Item $Menu 'Starta om' { Restart-Main }
$MiCode = Add-Item $Menu 'Kod ändrad: Starta om' { Restart-Main }
[void]$Menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator))
$MiDev = Add-Item $Menu 'Dev-läge' {
	$Settings.devMode = -not $Settings.devMode
	Save-Settings
	$running = @($Main, $Sb) | Where-Object { $_.State -in @('Running', 'Starting') }
	if ($running) {
		$what = if ($Settings.devMode) { 'på' } else { 'av' }
		$answer = [System.Windows.Forms.MessageBox]::Show("Dev-läge är nu $what. Starta om nu för att byta läge?", 'Learning Engine', [System.Windows.Forms.MessageBoxButtons]::YesNo, [System.Windows.Forms.MessageBoxIcon]::Question)
		if ($answer -eq [System.Windows.Forms.DialogResult]::Yes) {
			if ($Main.State -in @('Running', 'Starting')) { Restart-Main }
			if ($Sb.State -in @('Running', 'Starting')) { [void](Start-Op 'sandbox' @((StopStep $Sb), (StartStep $Sb)) $null) }
		}
	}
}
$MiAuto = Add-Item $Menu 'Starta med Windows' {
	$Settings.startWithWindows = -not $Settings.startWithWindows
	Save-Settings
	if ($Settings.startWithWindows) { New-Shortcut $StartupLnk '-Autostart' } elseif (Test-Path $StartupLnk) { Remove-Item -LiteralPath $StartupLnk -Force }
}
$MiBrowser = Add-Item $Menu 'Öppna i webbläsare' { $Settings.openInBrowser = -not $Settings.openInBrowser; Save-Settings }
$MiLog = Add-Item $Menu 'Visa logg' { if (Test-Path $Main.Log) { Start-Process notepad.exe -ArgumentList ('"' + $Main.Log + '"') } }
$MiSb = Add-Item $Menu 'Sandbox ○' $null
$MiSbStart = Add-Item $MiSb 'Starta' { Start-Sandbox }
$MiSbStop = Add-Item $MiSb 'Stoppa' { Stop-Sandbox }
$MiSbOpen = Add-Item $MiSb 'Öppna' { Open-Window $Sb }
$MiSbSnap = Add-Item $MiSb 'Snapshot' { Invoke-SandboxCommand 'Snapshot' 'sandbox:snapshot' }
$MiSbReset = Add-Item $MiSb 'Reset' $null
[void]$Menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator))
$MiQuit = Add-Item $Menu 'Avsluta' { Quit-Tray }

# Reset ▸ Clean + one entry per exp/* branch of the sandbox vault, listed fresh each time.
$MiSbReset.DropDownItems.Add('(laddar)') | Out-Null
$MiSbReset.add_DropDownOpening({
		try {
			$MiSbReset.DropDownItems.Clear()
			[void](Add-Item $MiSbReset 'Clean' { Invoke-SandboxCommand 'Reset' 'sandbox:reset' })
			foreach ($b in Get-ExpBranches) {
				$name = $b.Substring(4)
				[void](Add-Item $MiSbReset $b { param($d) Invoke-SandboxCommand $d.Label $d.Args } @{ Label = "Reset $b"; Args = "sandbox:reset -- --exp $name" })
			}
		} catch { Write-TrayLog $Main.Log "ERROR (reset menu): $_" }
	})

$Menu.add_Opening({ try { Update-Ui } catch { } })

function Update-Ui {
	if ($script:Exited) { return }
	$st = $Main.State
	$mainBusy = [bool]$Ops.main
	$sbBusy = [bool]$Ops.sandbox
	$MiStart.Enabled = (-not $mainBusy) -and $st -in @('Stopped', 'Error')
	$MiStop.Enabled = (-not $mainBusy) -and $st -in @('Running', 'Starting')
	$MiRestart.Enabled = (-not $mainBusy) -and $st -eq 'Running'
	$MiCode.Visible = $CodeChanged -and $st -eq 'Running'
	$MiCode.Enabled = -not $mainBusy
	$MiDev.Checked = [bool]$Settings.devMode
	$MiAuto.Checked = [bool]$Settings.startWithWindows
	$MiBrowser.Checked = [bool]$Settings.openInBrowser

	$sbOn = Test-SandboxConfigured
	$MiSb.Visible = $sbOn
	if ($sbOn) {
		$sbRunning = $Sb.State -in @('Running', 'Starting')
		$MiSb.Text = if ($Sb.State -eq 'Running') { 'Sandbox ●' } else { 'Sandbox ○' }
		$MiSbStart.Enabled = (-not $sbBusy) -and -not $sbRunning -and $Sb.State -ne 'Stopping'
		$MiSbStop.Enabled = (-not $sbBusy) -and $sbRunning
		$MiSbOpen.Enabled = $Sb.State -eq 'Running'
		$MiSbSnap.Enabled = -not $sbBusy
		$MiSbReset.Enabled = -not $sbBusy
	}

	$syncState = if ($Main.Health -and $Main.Health.sync) { $Main.Health.sync.state } else { $null }
	switch ($st) {
		'Running' { if ($mainBusy -or $syncState -in @('syncing', 'warning')) { $color = '#e0af68' } else { $color = '#73c991' }; $text = 'körs' }
		'Starting' { $color = '#e0af68'; $text = 'startar…' }
		'Stopping' { $color = '#e0af68'; $text = 'stoppar…' }
		'Error' { $color = '#f7768e'; $text = 'fel' }
		default { $color = '#8a8f98'; $text = 'stoppad' }
	}
	$Notify.Icon = Get-StatusIcon $color ($CodeChanged -and $st -eq 'Running')
	$tip = "Learning Engine: $text"
	if ($st -eq 'Running' -and $syncState -eq 'warning') { $tip += ' (vault-varning)' }
	if ($tip.Length -gt 63) { $tip = $tip.Substring(0, 63) }
	$Notify.Text = $tip
}

# ---------- quit / logoff ----------
$AppCtx = New-Object System.Windows.Forms.ApplicationContext
$Quitting = $false

$Exited = $false
function Exit-Tray {
	$script:Exited = $true
	$Timer.Stop()
	foreach ($w in $Watchers) { $w.EnableRaisingEvents = $false; $w.Dispose() }
	$Notify.Visible = $false
	$Notify.Dispose()
	$AppCtx.ExitThread()
}

# Avsluta: stop the Engine and (if it runs) the whole sandbox (Engine + supabase stop), then close the tray.
# Advanced by the timer (Step-Quit): running operations finish first.
function Quit-Tray { $script:Quitting = $true; Step-Quit }

function Step-Quit {
	if (-not $script:Quitting) { return }
	$mainUp = $Main.State -in @('Starting', 'Running', 'Stopping')
	$sbUp = $Sb.State -in @('Starting', 'Running', 'Stopping')
	if (-not $Ops.main -and $mainUp) { [void](Start-Op 'main' @((StopStep $Main)) $null) }
	if (-not $Ops.sandbox -and $sbUp) { Stop-Sandbox }
	if (-not $Ops.main -and -not $Ops.sandbox -and -not $mainUp -and -not $sbUp) { Exit-Tray }
}

$EndWin = New-Object EngineTrayWindow
$EndWin.add_EndSession({
		try {
			$EndWin.BlockShutdown('Learning Engine sparar vault-ändringar…')
			Stop-InstanceSync $Main
			if ($Sb.State -in @('Running', 'Starting', 'Stopping')) { Stop-InstanceSync $Sb }
		} catch { } finally { $EndWin.UnblockShutdown() }
		Exit-Tray
	})

# ---------- main loop ----------
$Tick = 0
$Timer = New-Object System.Windows.Forms.Timer
$Timer.Interval = 500
$Timer.add_Tick({
		try {
			$script:Tick++
			$pollNow = ($script:Tick % 4) -eq 0
			foreach ($inst in @($Main, $Sb)) {
				if ($inst.Sandbox -and -not (Test-SandboxConfigured)) { continue }
				# Every 2 s; every 0.5 s while starting/stopping.
				if ($pollNow -or $inst.State -in @('Starting', 'Stopping')) { Poll-Health $inst }
				Update-Instance $inst
			}
			Step-Op 'main'
			Step-Op 'sandbox'
			Step-Quit
			if ($OpenSignal.WaitOne(0)) { Open-Main }
			Update-Ui
		} catch { Write-TrayLog $Main.Log "ERROR (timer): $_" }
	})

[System.Windows.Forms.Application]::EnableVisualStyles()
[System.Windows.Forms.Application]::add_ThreadException({ param($s, $e) Write-TrayLog $Main.Log "ERROR (unhandled): $($e.Exception.Message)" })

$Notify.ContextMenuStrip = $Menu
$Notify.add_MouseDoubleClick({ param($s, $e) if ($e.Button -eq [System.Windows.Forms.MouseButtons]::Left) { try { Open-Main; Update-Ui } catch { } } })
Update-Ui
$Notify.Visible = $true
$Timer.Start()

if ($Autostart) { [void](Start-Op 'main' @((StartStep $Main)) $null) }
if ($Open) { Open-Main }

[System.Windows.Forms.Application]::Run($AppCtx)
$Mutex.ReleaseMutex()
