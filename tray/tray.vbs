' Starts the Learning Engine tray (tray.ps1) without any window (Archive/desktop-app-plan.md step 6).
' Arguments are passed on: -Autostart (start the Engine), -Open (start it if needed and open the app window).
Set sh = CreateObject("WScript.Shell")
dir = CreateObject("Scripting.FileSystemObject").GetParentFolderName(WScript.ScriptFullName)
args = ""
For Each a In WScript.Arguments
	args = args & " " & a
Next
sh.Run "powershell.exe -NoProfile -STA -ExecutionPolicy Bypass -WindowStyle Hidden -File """ & dir & "\tray.ps1""" & args, 0, False
