#requires -Version 5.1
<#
.SYNOPSIS
  Install (or remove) the DSH app shortcuts: one on the Desktop and one in the Start Menu.

.DESCRIPTION
  "Install" here means: a launcher the OS can click, with a real icon, that boots dsh web
  if needed and opens it as an app window. There is no proxy in this path - the browser
  talks to dsh directly.

  It deliberately does NOT touch Chrome's own PWA install database: that requires either a
  manual click on the omnibox install icon or the WebAppInstallForceList policy, and the
  policy key under HKCU\Software\Policies needs administrator rights on most machines.

.PARAMETER Uninstall
  Remove the shortcuts instead of creating them.

.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File install.ps1
  powershell -NoProfile -ExecutionPolicy Bypass -File install.ps1 -Uninstall
#>
[CmdletBinding()]
param(
	[int]$Port = 3081,
	[int]$ShellPort = 3084,
	[string]$AppName = 'DSH',
	[switch]$NoTabs,
	[switch]$NoDesktop,
	[switch]$NoStartMenu,
	[switch]$Uninstall
)

$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent $PSCommandPath
$IconPath = Join-Path $Root 'icons\dsh.ico'
$LaunchVbs = Join-Path $Root 'launch.vbs'
$LaunchPs1 = Join-Path $Root 'launch.ps1'

$desktop = [Environment]::GetFolderPath('Desktop')
$startMenu = Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs'
$targets = @()
if (-not $NoDesktop) { $targets += (Join-Path $desktop ($AppName + '.lnk')) }
if (-not $NoStartMenu) { $targets += (Join-Path $startMenu ($AppName + '.lnk')) }

if ($Uninstall) {
	foreach ($path in $targets) {
		if (Test-Path -LiteralPath $path) {
			Remove-Item -LiteralPath $path -Force
			Write-Host ('removed  {0}' -f $path)
		}
	}
	Write-Host 'shortcuts removed (dsh web keeps running; close it manually if needed).'
	return
}

if (-not (Test-Path -LiteralPath $IconPath)) {
	$generator = Join-Path $Root 'make-icons-whale.mjs'
	if (-not (Test-Path -LiteralPath $generator)) { $generator = Join-Path $Root 'make-icons.mjs' }
	if (Test-Path -LiteralPath $generator) {
		Write-Host 'icons missing; generating'
		& (Get-Command node.exe).Source $generator
	}
	if (-not (Test-Path -LiteralPath $IconPath)) { throw 'icons\dsh.ico not found and could not be generated' }
}
if (-not (Test-Path -LiteralPath $LaunchPs1)) { throw 'launch.ps1 not found next to install.ps1' }

# no-console launcher: wscript -> powershell -WindowStyle Hidden
$vbs = @'
Option Explicit
Dim shell, fso, root, args, i, command
Set shell = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
root = fso.GetParentFolderName(WScript.ScriptFullName)
args = ""
For i = 0 To WScript.Arguments.Count - 1
	args = args & " " & WScript.Arguments(i)
Next
command = "powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File """ & root & "\launch.ps1""" & args
shell.Run command, 0, False
'@
Set-Content -LiteralPath $LaunchVbs -Value $vbs -Encoding ASCII
Write-Host ('wrote    {0}' -f $LaunchVbs)

$wscript = Join-Path $env:SystemRoot 'System32\wscript.exe'
$arguments = '"{0}" -Port {1} -ShellPort {2}' -f $LaunchVbs, $Port, $ShellPort
if ($NoTabs) { $arguments += ' -Tabs:$false' }
$shell = New-Object -ComObject WScript.Shell
foreach ($path in $targets) {
	$shortcut = $shell.CreateShortcut($path)
	$shortcut.TargetPath = $wscript
	$shortcut.Arguments = $arguments
	$shortcut.WorkingDirectory = $Root
	$shortcut.IconLocation = '{0},0' -f $IconPath
	$shortcut.Description = 'DeepSeek Harness (app window)'
	$shortcut.WindowStyle = 1
	$shortcut.Save()
	Write-Host ('created  {0}' -f $path)
}

Write-Host ''
Write-Host ('installed: {0}' -f $AppName)
Write-Host ('  launcher : {0}' -f $LaunchVbs)
Write-Host ('  app url  : http://127.0.0.1:{0}/' -f $Port)
Write-Host 'double-click the shortcut; it starts dsh web if needed and opens the app window.'
