# Lance le serveur (127.0.0.1 uniquement) puis un tunnel Cloudflare temporaire (HTTPS).
# Le code d'accès est généré à chaque lancement et affiché dans ce terminal seulement.
# Usage : powershell -ExecutionPolicy Bypass -File .\start-tunnel.ps1
$ErrorActionPreference = 'Stop'
Set-Location $PSScriptRoot

$cf = Join-Path ${env:ProgramFiles(x86)} 'cloudflared\cloudflared.exe'
if (-not (Test-Path $cf)) { $cf = (Get-Command cloudflared -ErrorAction Stop).Source }

$bytes = New-Object byte[] 18
[System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
$code = [Convert]::ToBase64String($bytes).Replace('+', 'A').Replace('/', 'B')

$env:ACCESS_CODE = $code
$env:HOST = '127.0.0.1'
$env:PORT = '3000'
$env:TRUST_CLOUDFLARE = '1'

$server = Start-Process -FilePath node -ArgumentList 'server.js', '--access-code' -NoNewWindow -PassThru
try {
  Start-Sleep -Seconds 2
  Write-Host ''
  Write-Host "Code d'accès à transmettre aux collaborateurs : $code" -ForegroundColor Yellow
  Write-Host "Le lien https://....trycloudflare.com s'affiche ci-dessous. Ctrl+C pour tout arrêter." -ForegroundColor Yellow
  Write-Host ''
  & $cf tunnel --no-autoupdate --url http://127.0.0.1:3000
} finally {
  if (-not $server.HasExited) { Stop-Process -Id $server.Id }
}
