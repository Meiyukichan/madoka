#requires -Version 5.1
<#
.SYNOPSIS
  Open DSH as a desktop app window. No proxy, no forwarding layer.

.DESCRIPTION
  This script only does three things:

    1. check whether a dsh web instance is already answering on -Port
    2. start `dsh web --no-open --port <Port>` if it is not, and read the
       `dsh web: http://...?token=...` line from its stdout
    3. open `chrome --app=http://127.0.0.1:<Port>/?token=...`

  The browser talks to dsh directly; nothing sits in between. The launch token is
  random per process, so it is cached in %LOCALAPPDATA%\dsh-pwa\token.json for the
  lifetime of that process and reused on the next launch. After the first open the
  token has done its job: dsh drops a 30-day session cookie, so later launches work
  even without it.

.PARAMETER Port
  Port the dsh web instance listens on (default 3081). Keep it different from the
  3080 instance you develop against.

.PARAMETER Browser
  auto (default), chrome, or edge.

.PARAMETER NoOpen
  Do the health/start work but do not open a window.

.PARAMETER Restart
  Kill whatever listens on -Port and start a fresh instance.

.PARAMETER DshHome
  Run against an isolated DSH_HOME instead of ~/.dsh.

.PARAMETER Tabs
  Open a tab strip inside the app window. The strip page is served by
  shell-static.mjs on -ShellPort; it only serves that one page - dsh traffic is
  never proxied, the iframes talk to dsh directly.

.PARAMETER ShellPort
  Port for the static tab page (default 3082). Only used with -Tabs.

.PARAMETER ExtraTabs
  Additional tabs as label=url, e.g. 'Dev=http://127.0.0.1:3080/'.

.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File launch.ps1
  powershell -NoProfile -ExecutionPolicy Bypass -File launch.ps1 -NoOpen
  powershell -NoProfile -ExecutionPolicy Bypass -File launch.ps1 -Tabs -ExtraTabs 'Dev=http://127.0.0.1:3080/'
#>
[CmdletBinding()]
param(
	[int]$Port = 3081,
	[ValidateSet('auto', 'chrome', 'edge')][string]$Browser = 'auto',
	[switch]$NoOpen,
	[switch]$Restart,
	[string]$DshHome = '',
	[switch]$Tabs = $true,
	[int]$ShellPort = 3084,
	[string[]]$ExtraTabs = @()
)

$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent $PSCommandPath
$LogDir = Join-Path $env:LOCALAPPDATA 'dsh-pwa'
$LogPath = Join-Path $LogDir 'launch.log'
$WebLog = Join-Path $LogDir 'dsh-web.log'
$WebErr = Join-Path $LogDir 'dsh-web.err.log'
$TokenPath = Join-Path $LogDir 'token.json'
New-Item -ItemType Directory -Force -Path $LogDir | Out-Null

function Write-Log {
	param([string]$Message)
	$line = '[{0}] {1}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $Message
	try { Add-Content -LiteralPath $LogPath -Value $line -Encoding UTF8 } catch { }
	Write-Verbose $line
}

function Test-TcpPort {
	param([int]$TargetPort)
	try {
		$client = New-Object System.Net.Sockets.TcpClient
		$task = $client.ConnectAsync('127.0.0.1', $TargetPort)
		$ok = $task.Wait(300)
		$client.Close()
		return $ok
	} catch {
		return $false
	}
}

function Test-Dsh {
	param([int]$TargetPort)
	try {
		$response = Invoke-WebRequest -Uri ('http://127.0.0.1:{0}/manifest.webmanifest' -f $TargetPort) -TimeoutSec 2 -UseBasicParsing
		return ($response.StatusCode -eq 200)
	} catch {
		return $false
	}
}

function Get-NullStdinFile {
	# A child that inherits the caller's stdin keeps the pipe open and makes the caller
	# hang waiting for EOF; hand it an empty file instead.
	$tempRoot = [System.IO.Path]::GetTempPath()
	if ([string]::IsNullOrWhiteSpace($tempRoot)) { $tempRoot = $env:LOCALAPPDATA }
	$stdinFile = [System.IO.Path]::Combine($tempRoot, 'dsh-pwa-stdin.txt')
	if ([string]::IsNullOrWhiteSpace($stdinFile)) { throw 'cannot resolve a temp file for stdin redirection' }
	if (-not (Test-Path -LiteralPath $stdinFile)) { Set-Content -LiteralPath $stdinFile -Value '' -Encoding ASCII }
	return $stdinFile
}

function Get-PortOwner {
	param([int]$TargetPort)
	try {
		$connection = Get-NetTCPConnection -State Listen -LocalPort $TargetPort -ErrorAction Stop | Select-Object -First 1
		if ($null -eq $connection) { return $null }
		return [int]$connection.OwningProcess
	} catch {
		return $null
	}
}

function Stop-PortOwner {
	param([int]$TargetPort)
	$ownerId = Get-PortOwner -TargetPort $TargetPort
	if ($null -eq $ownerId) {
		Write-Log ('no listener on port {0}' -f $TargetPort)
		return
	}
	Write-Log ('restart: stopping pid {0} on port {1}' -f $ownerId, $TargetPort)
	Stop-Process -Id $ownerId -Force -ErrorAction SilentlyContinue
	Start-Sleep -Milliseconds 800
}

function Read-TokenFromLog {
	if (-not (Test-Path -LiteralPath $WebLog)) { return $null }
	$text = Get-Content -LiteralPath $WebLog -Raw -ErrorAction SilentlyContinue
	if ([string]::IsNullOrWhiteSpace($text)) { return $null }
	$matches = [regex]::Matches($text, 'token=([A-Za-z0-9_-]{16,})')
	if ($matches.Count -eq 0) { return $null }
	return $matches[$matches.Count - 1].Groups[1].Value
}

function Read-CachedToken {
	if (-not (Test-Path -LiteralPath $TokenPath)) { return $null }
	try {
		$entry = Get-Content -LiteralPath $TokenPath -Raw | ConvertFrom-Json
	} catch {
		return $null
	}
	if ($null -eq $entry -or [int]$entry.port -ne $Port) { return $null }
	$ownerId = Get-PortOwner -TargetPort $Port
	if ($null -eq $ownerId -or $ownerId -ne [int]$entry.pid) { return $null }
	return [string]$entry.token
}

function Save-CachedToken {
	param([string]$Token)
	$ownerId = Get-PortOwner -TargetPort $Port
	$entry = [pscustomobject]@{
		port      = $Port
		pid       = $ownerId
		token     = $Token
		startedAt = (Get-Date).ToString('o')
	}
	try { Set-Content -LiteralPath $TokenPath -Value ($entry | ConvertTo-Json -Compress) -Encoding UTF8 } catch { }
}

function Resolve-DshBin {
	$command = Get-Command dsh -ErrorAction SilentlyContinue
	if ($null -eq $command) { return $null }
	$source = $command.Source
	if ($source -like '*.cmd') { return $source }
	$bin = Join-Path (Split-Path -Parent $source) 'node_modules\@deepseek-ai\dsh\lib\bin.js'
	if (Test-Path -LiteralPath $bin) { return $bin }
	return $source
}

function Start-DshWeb {
	$bin = Resolve-DshBin
	if ($null -eq $bin) { throw 'dsh CLI not found on PATH; install dsh or start it manually' }
	# Fresh stdout file: the token regex must not match a previous process's line.
	Remove-Item -LiteralPath $WebLog, $WebErr -Force -ErrorAction SilentlyContinue
	$arguments = @('web', '--no-open', '--port', [string]$Port)
	Write-Log ('starting dsh web on port {0}: {1} {2}' -f $Port, $bin, ($arguments -join ' '))
	if (-not [string]::IsNullOrWhiteSpace($DshHome)) {
		$env:DSH_HOME = $DshHome
		Write-Log ('DSH_HOME override: {0}' -f $DshHome)
	}
	$nullStdin = Get-NullStdinFile
	if ($bin -like '*.cmd') {
		Start-Process -FilePath $bin -ArgumentList $arguments -WindowStyle Hidden -RedirectStandardInput $nullStdin -RedirectStandardOutput $WebLog -RedirectStandardError $WebErr | Out-Null
	} else {
		Start-Process -FilePath (Get-Command node.exe -ErrorAction Stop).Source -ArgumentList (@($bin) + $arguments) -WindowStyle Hidden -RedirectStandardInput $nullStdin -RedirectStandardOutput $WebLog -RedirectStandardError $WebErr | Out-Null
	}

	$token = $null
	# First boot of a thick profile takes a while (~40s here); wait for both the port
	# and the printed token.
	for ($i = 0; $i -lt 300; $i++) {
		Start-Sleep -Milliseconds 500
		if ($null -eq $token) { $token = Read-TokenFromLog }
		if ($null -ne $token -and (Test-Dsh -TargetPort $Port)) {
			Write-Log ('dsh web is up on port {0} after ~{1:N1}s (token captured)' -f $Port, ($i * 0.5))
			return $token
		}
	}
	$tail = ''
	if (Test-Path -LiteralPath $WebErr) {
		$tail = (Get-Content -LiteralPath $WebErr -Tail 20 -ErrorAction SilentlyContinue) -join ' / '
	}
	throw ('dsh web did not come up on port {0} within 150s. stderr: {1}' -f $Port, $tail)
}

function Test-Shell {
	param([int]$TargetPort)
	try {
		$response = Invoke-WebRequest -Uri ('http://127.0.0.1:{0}/tabs' -f $TargetPort) -TimeoutSec 2 -UseBasicParsing
		return ($response.StatusCode -eq 200)
	} catch {
		return $false
	}
}

function Start-Shell {
	param([string]$TabSpec)
	$node = (Get-Command node.exe -ErrorAction Stop).Source
	$script = Join-Path $Root 'shell-static.mjs'
	if (-not (Test-Path -LiteralPath $script)) { throw 'shell-static.mjs not found next to launch.ps1' }
	$stdout = Join-Path $LogDir 'shell.log'
	$stderr = Join-Path $LogDir 'shell.err.log'
	$env:SHELL_PORT = [string]$ShellPort
	$env:SHELL_TABS = $TabSpec
	Write-Log ('starting static tab page on port {0} (no proxying): {1}' -f $ShellPort, $TabSpec)
	Start-Process -FilePath $node -ArgumentList @($script) -WorkingDirectory $Root -WindowStyle Hidden -RedirectStandardInput (Get-NullStdinFile) -RedirectStandardOutput $stdout -RedirectStandardError $stderr | Out-Null
	for ($i = 0; $i -lt 40; $i++) {
		Start-Sleep -Milliseconds 250
		if (Test-Shell -TargetPort $ShellPort) { return }
	}
	throw ('the static tab page did not become ready on port {0}; see {1}' -f $ShellPort, $stderr)
}

function Resolve-InstalledAppShortcut {
	# An installed PWA gets its own Start Menu shortcut (target chrome_proxy.exe with
	# --app-id). Launching that one is what gives window-controls-overlay and lets Chrome
	# remember the collapsed title bar, so prefer it over `chrome --app=`.
	$programs = Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs'
	if ([string]::IsNullOrWhiteSpace($programs)) { return $null }
	if (-not (Test-Path -LiteralPath $programs)) { return $null }
	$shell = New-Object -ComObject WScript.Shell
	$links = Get-ChildItem -LiteralPath $programs -Recurse -Filter '*.lnk' -File -ErrorAction SilentlyContinue
	foreach ($link in $links) {
		if ($link.Name -ne 'DSH.lnk') { continue }
		try { $shortcut = $shell.CreateShortcut($link.FullName) } catch { continue }
		$target = [string]$shortcut.TargetPath
		$arguments = [string]$shortcut.Arguments
		if ($target -like '*chrome_proxy.exe' -or $arguments -like '*--app-id=*') { return $link.FullName }
	}
	return $null
}

function Resolve-BrowserExe {
	$candidates = @()
	if ($Browser -eq 'auto' -or $Browser -eq 'chrome') {
		$candidates += @(
			(Join-Path $env:ProgramFiles 'Google\Chrome\Application\chrome.exe'),
			(Join-Path ${env:ProgramFiles(x86)} 'Google\Chrome\Application\chrome.exe'),
			(Join-Path $env:LOCALAPPDATA 'Google\Chrome\Application\chrome.exe')
		)
	}
	if ($Browser -eq 'auto' -or $Browser -eq 'edge') {
		$candidates += @(
			(Join-Path ${env:ProgramFiles(x86)} 'Microsoft\Edge\Application\msedge.exe'),
			(Join-Path $env:ProgramFiles 'Microsoft\Edge\Application\msedge.exe')
		)
	}
	foreach ($candidate in $candidates) {
		if (Test-Path -LiteralPath $candidate) { return $candidate }
	}
	return $null
}

# ---------------------------------------------------------------- main
try {
	if ($Restart) { Stop-PortOwner -TargetPort $Port }

	$healthy = Test-Dsh -TargetPort $Port
	$token = $null

	if ($healthy) {
		$token = Read-CachedToken
		if ($null -eq $token) {
			# Token file missing or stale (dsh was started by something else): recover the
			# line from the stdout log, then persist it so later launches read the file only.
			$token = Read-TokenFromLog
			if ($null -ne $token) {
				Save-CachedToken -Token $token
				Write-Log ('recovered token from dsh-web.log and cached it for port {0}' -f $Port)
			}
		}
		if ($null -ne $token) {
			Write-Log ('reusing running dsh web on port {0} (token from cache)' -f $Port)
		} else {
			Write-Log ('dsh web on port {0} is up but no token is known; relying on the existing browser session' -f $Port)
		}
	} else {
		if (Test-TcpPort -TargetPort $Port) {
			throw ('port {0} is taken by something that is not a dsh web instance; pick another -Port.' -f $Port)
		}
		$token = Start-DshWeb
		Save-CachedToken -Token $token
	}

	$url = 'http://127.0.0.1:{0}/' -f $Port
	if (-not [string]::IsNullOrWhiteSpace($token)) { $url = '{0}?token={1}' -f $url, $token }

	$openUrl = $url
	if ($Tabs) {
		# The tab strip is just a page; each iframe loads dsh directly on its own port,
		# so no dsh request passes through this server.
		$entries = @('DSH=' + $url)
		foreach ($entry in $ExtraTabs) {
			if (-not [string]::IsNullOrWhiteSpace($entry)) { $entries += $entry.Trim() }
		}
		$tabSpec = $entries -join ','
		if (-not (Test-Shell -TargetPort $ShellPort)) {
			if (Test-TcpPort -TargetPort $ShellPort) {
				throw ('port {0} is taken by something that is not the DSH tab page; pick another -ShellPort.' -f $ShellPort)
			}
			Start-Shell -TabSpec $tabSpec
		} else {
			Write-Log ('static tab page already up on port {0}' -f $ShellPort)
		}
		$openUrl = 'http://127.0.0.1:{0}/tabs' -f $ShellPort
	}

	if ($NoOpen) {
		Write-Log ('NoOpen set; not opening a window ({0})' -f $openUrl)
		Write-Host ('dsh web ready: {0}' -f $openUrl)
		return
	}

	$installedApp = Resolve-InstalledAppShortcut
	if ($null -ne $installedApp) {
		Write-Log ('launching installed app (title bar collapsed into tabs): {0}' -f $installedApp)
		Start-Process -FilePath $installedApp
		return
	}

	$exe = Resolve-BrowserExe
	if ($null -eq $exe) {
		Write-Log 'no Chromium browser found; falling back to the default browser'
		Start-Process $openUrl
		return
	}
	Write-Log ('opening app window: {0} --app={1}' -f $exe, $openUrl)
	Start-Process -FilePath $exe -ArgumentList ('--app=' + $openUrl) | Out-Null
} catch {
	Write-Log ('ERROR: {0}' -f $_.Exception.Message)
	Write-Log ('  at {0}' -f $_.InvocationInfo.PositionMessage)
	Write-Error $_.Exception.Message
	exit 1
}
