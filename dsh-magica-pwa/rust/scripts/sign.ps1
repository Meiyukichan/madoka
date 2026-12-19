<#
.SYNOPSIS
  Authenticode-sign dsh-magica-pwa.exe.

.DESCRIPTION
  Windows SmartScreen only trusts "trusted code-signing certificates". This script supports three
  certificate sources:

  1. PFX file (most common in CI; certificate restored from Secrets to a temporary file)
       ./scripts/sign.ps1 -Pfx .\cert.pfx -PfxPassword $env:CERT_PASSWORD

  2. Thumbprint in the certificate store (certificate installed in CurrentUser\My or LocalMachine\My)
       ./scripts/sign.ps1 -Thumbprint ABCDEF...

  3. Self-signed (**for pipeline verification only**; other machines will still warn)
       ./scripts/sign.ps1 -SelfSigned

  A timestamp is required: certificates usually expire in 1–3 years, and a timestamped
  signature remains valid after expiry.
#>
[CmdletBinding(DefaultParameterSetName = 'Pfx')]
param(
    [string]$Exe,

    [Parameter(ParameterSetName = 'Pfx', Mandatory = $true)]
    [string]$Pfx,

    [Parameter(ParameterSetName = 'Pfx')]
    [string]$PfxPassword,

    [Parameter(ParameterSetName = 'Store', Mandatory = $true)]
    [string]$Thumbprint,

    [Parameter(ParameterSetName = 'Self', Mandatory = $true)]
    [switch]$SelfSigned,

    [string]$TimestampUrl = 'http://timestamp.digicert.com'
)

$ErrorActionPreference = 'Stop'

# $PSScriptRoot is unreliable in param defaults (may be empty when invoked with -File), so
# compute it outside.
if (-not $Exe) {
    $here = Split-Path -Parent $MyInvocation.MyCommand.Path
    $Exe = Join-Path $here '..\target\release\dsh-magica-pwa.exe'
}

function Find-SignTool {
    $cmd = Get-Command signtool.exe -ErrorAction SilentlyContinue
    if ($cmd) { return $cmd.Source }

    $kits = 'C:\Program Files (x86)\Windows Kits\10\bin'
    if (Test-Path $kits) {
        $found = Get-ChildItem $kits -Recurse -Filter signtool.exe -ErrorAction SilentlyContinue |
            Where-Object { $_.FullName -match '\\x64\\' } |
            Sort-Object FullName -Descending |
            Select-Object -First 1
        if ($found) { return $found.FullName }
    }
    throw '找不到 signtool.exe：请安装 Windows SDK（签名工具组件），或把 signtool 放进 PATH。'
}

if (-not (Test-Path $Exe)) {
    throw "找不到待签名文件：$Exe（先运行 cargo build --release）"
}

$signTool = Find-SignTool
Write-Host "signtool : $signTool"
Write-Host "target   : $Exe"

$arguments = @('sign', '/fd', 'SHA256', '/td', 'SHA256', '/tr', $TimestampUrl, '/v')

switch ($PSCmdlet.ParameterSetName) {
    'Pfx' {
        $arguments += @('/f', (Resolve-Path $Pfx).Path)
        if ($PfxPassword) { $arguments += @('/p', $PfxPassword) }
    }
    'Store' {
        $cert = Get-ChildItem Cert:\CurrentUser\My, Cert:\LocalMachine\My -ErrorAction SilentlyContinue |
            Where-Object { $_.Thumbprint -eq $Thumbprint } |
            Select-Object -First 1
        if (-not $cert) { throw "证书存储里找不到指纹 $Thumbprint" }
        Write-Host "证书     : $($cert.Subject)"
        $arguments += @('/sha1', $Thumbprint)
    }
    'Self' {
        # For pipeline verification only: a self-signed certificate is not trusted by any other machine.
        $name = "CN=dsh-magica-pwa self-signed (pipeline test)"
        $cert = Get-ChildItem Cert:\CurrentUser\My -ErrorAction SilentlyContinue |
            Where-Object { $_.Subject -eq $name } |
            Select-Object -First 1
        if (-not $cert) {
            Write-Host '生成自签名证书（仅本机信任）…'
            $cert = New-SelfSignedCertificate -Type CodeSigningCert -Subject $name `
                -KeyUsage DigitalSignature -CertStoreLocation 'Cert:\CurrentUser\My' `
                -NotAfter (Get-Date).AddYears(3) -TextExtension @('2.5.29.37={text}1.3.6.1.5.5.7.3.3')
        }
        Write-Host "证书     : $($cert.Subject)  $($cert.Thumbprint)"
        $arguments += @('/sha1', $cert.Thumbprint)
    }
}

$arguments += $Exe
& $signTool @arguments
if ($LASTEXITCODE -ne 0) { throw "signtool 退出码 $LASTEXITCODE" }

$signature = Get-AuthenticodeSignature $Exe
Write-Host ''
Write-Host "签名状态 : $($signature.Status)"
Write-Host "签名者   : $($signature.SignerCertificate.Subject)"
Write-Host "时间戳   : $($signature.TimeStamperCertificate.Subject)"
if ($signature.Status -ne 'Valid') {
    if ($PSCmdlet.ParameterSetName -eq 'Self') {
        Write-Warning '自签名在未安装该证书的机器上是 NotTrusted —— 这是预期行为，仅用于验证流水线。'
    }
    else {
        throw "签名未通过验证：$($signature.StatusMessage)"
    }
}
