# Home Music Player のサーバーを停止します
$root = Split-Path -Parent $PSScriptRoot
$port = 8686
$configPath = Join-Path $root 'data\config.json'
if (Test-Path $configPath) {
  try {
    $cfg = Get-Content $configPath -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($cfg.port) { $port = [int]$cfg.port }
  } catch { }
}
try {
  Invoke-RestMethod -Method Post -Uri "http://localhost:$port/api/shutdown" -Headers @{ 'x-hmp' = '1' } -TimeoutSec 3 | Out-Null
  Write-Host 'Home Music Player を停止しました。'
} catch {
  Write-Host 'Home Music Player は起動していません。'
}
