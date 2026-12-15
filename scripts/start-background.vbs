' Starts Tailscale Local Sync with no console window.
' Used by the control panel's autostart shortcut.
Option Explicit

Dim shell, fso, scriptDir, projectRoot, launcher
Set shell = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")

scriptDir = fso.GetParentFolderName(WScript.ScriptFullName)
projectRoot = fso.GetParentFolderName(scriptDir)
launcher = projectRoot & "\Start Local Sync.cmd"

If Not fso.FileExists(launcher) Then
    MsgBox "Could not find Start Local Sync.cmd next to the scripts folder.", 16, "Tailscale Local Sync"
    WScript.Quit 1
End If

shell.CurrentDirectory = projectRoot
' 0 = hidden window, False = do not wait for it to finish
shell.Run "cmd /c """ & launcher & """ --background", 0, False
