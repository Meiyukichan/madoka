# Print the current DSH web URL with the PWA-cached token (DPAPI, current user).
# Usage: $url = & tools/e2e/pwa-url.ps1
# Do not paste the output (it contains the bearer token) into logs or test reports.
param(
  [string]$TokenFile = "$env:LOCALAPPDATA\dsh-magica-pwa\config\token.json",
  [int]$Port = 3080
)
Add-Type -AssemblyName System.Security
$state = Get-Content -LiteralPath $TokenFile -Raw -Encoding utf8 | ConvertFrom-Json
if (-not $state.tokenEnc) {
  Write-Error "tokenEnc missing in $TokenFile"
  exit 1
}
$bytes = New-Object byte[] ($state.tokenEnc.Length / 2)
for ($i = 0; $i -lt $bytes.Length; $i++) {
  $bytes[$i] = [Convert]::ToByte($state.tokenEnc.Substring($i * 2, 2), 16)
}
$plain = [System.Security.Cryptography.ProtectedData]::Unprotect(
  $bytes,
  $null,
  [System.Security.Cryptography.DataProtectionScope]::CurrentUser)
$token = [Text.Encoding]::UTF8.GetString($plain)
[Console]::WriteLine("http://127.0.0.1:$Port/?token=" + [uri]::EscapeDataString($token))
