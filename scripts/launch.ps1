# Home Music Player の起動スクリプト
# サーバーが動いていなければバックグラウンドで起動し、アプリ用のウィンドウを開きます。
#   -NoWindow : サーバーだけ起動してウィンドウは開かない
param([switch]$NoWindow)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$port = 8686
$configPath = Join-Path $root 'data\config.json'
if (Test-Path $configPath) {
  try {
    $cfg = Get-Content $configPath -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($cfg.port) { $port = [int]$cfg.port }
  } catch { }
}
$base = "http://localhost:$port"

function Test-Server {
  try {
    $r = Invoke-WebRequest -Uri "$base/api/ping" -UseBasicParsing -TimeoutSec 2
    return ($r.Content -match 'HomeMusicPlayer')
  } catch {
    return $false
  }
}

function Show-Error([string]$message) {
  Add-Type -AssemblyName PresentationFramework
  [System.Windows.MessageBox]::Show($message, 'Home Music Player', 'OK', 'Error') | Out-Null
}

if (-not (Test-Server)) {
  $node = (Get-Command node -ErrorAction SilentlyContinue).Source
  if (-not $node) {
    Show-Error "Node.js が見つかりません。https://nodejs.org/ から Node.js をインストールしてください。"
    exit 1
  }
  if (-not (Test-Path (Join-Path $root 'node_modules'))) {
    $npm = (Get-Command npm.cmd -ErrorAction SilentlyContinue).Source
    if ($npm) {
      Start-Process -FilePath $npm -ArgumentList 'install', '--omit=dev' -WorkingDirectory $root -WindowStyle Hidden -Wait
    }
  }
  Start-Process -FilePath $node -ArgumentList "`"$root\server\index.js`"" -WorkingDirectory $root -WindowStyle Hidden
  $ok = $false
  for ($i = 0; $i -lt 80; $i++) {
    Start-Sleep -Milliseconds 250
    if (Test-Server) { $ok = $true; break }
  }
  if (-not $ok) {
    Show-Error "サーバーを起動できませんでした。`n$root\data\server.log を確認してください。"
    exit 1
  }
}

if ($NoWindow) { exit 0 }

# Chrome / Edge の「アプリモード」で開く。
# 専用プロファイルを使うので、スマホからの操作で再生を始めても自動再生がブロックされません。
$candidates = @(
  "$env:ProgramFiles\Google\Chrome\Application\chrome.exe",
  "${env:ProgramFiles(x86)}\Google\Chrome\Application\chrome.exe",
  "$env:LOCALAPPDATA\Google\Chrome\Application\chrome.exe",
  "${env:ProgramFiles(x86)}\Microsoft\Edge\Application\msedge.exe",
  "$env:ProgramFiles\Microsoft\Edge\Application\msedge.exe"
)
$browser = $candidates | Where-Object { $_ -and (Test-Path $_) } | Select-Object -First 1
if ($browser) {
  $profileDir = Join-Path $root 'data\app-window'
  Start-Process -FilePath $browser -ArgumentList @(
    "--app=$base/",
    "--user-data-dir=`"$profileDir`"",
    '--autoplay-policy=no-user-gesture-required',
    '--no-first-run',
    '--no-default-browser-check',
    '--window-size=1280,820'
  )
} else {
  Start-Process "$base/"
}
