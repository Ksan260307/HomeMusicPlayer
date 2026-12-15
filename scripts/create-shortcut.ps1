# デスクトップとスタートメニューに起動用ショートカットを作成します
#   powershell -ExecutionPolicy Bypass -File scripts\create-shortcut.ps1
#   -NoStartMenu : スタートメニューには作らない
param([switch]$NoStartMenu)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$powershell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$icon = Join-Path $root 'scripts\app.ico'
$shell = New-Object -ComObject WScript.Shell

function New-AppShortcut([string]$path, [string]$script, [string]$description) {
  $lnk = $shell.CreateShortcut($path)
  $lnk.TargetPath = $powershell
  $lnk.Arguments = "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$root\scripts\$script`""
  $lnk.WorkingDirectory = $root
  $lnk.IconLocation = "$icon,0"
  $lnk.Description = $description
  $lnk.WindowStyle = 7 # 最小化で起動（黒い画面を出さない）
  $lnk.Save()
  Write-Host "作成しました: $path"
}

$desktop = [Environment]::GetFolderPath('Desktop')
New-AppShortcut (Join-Path $desktop 'Home Music Player.lnk') 'launch.ps1' 'Home Music Player を起動'

if (-not $NoStartMenu) {
  $programs = Join-Path ([Environment]::GetFolderPath('Programs')) 'Home Music Player'
  New-Item -ItemType Directory -Force -Path $programs | Out-Null
  New-AppShortcut (Join-Path $programs 'Home Music Player.lnk') 'launch.ps1' 'Home Music Player を起動'
  New-AppShortcut (Join-Path $programs 'Home Music Player を停止.lnk') 'stop.ps1' 'Home Music Player のサーバーを停止'
}
