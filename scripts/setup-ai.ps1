# AI 解析の環境を作ります（初回のみ・数分かかります）
#   powershell -ExecutionPolicy Bypass -File scripts\setup-ai.ps1
# data\ai-venv に Python の仮想環境を作り、CPU 版の PyTorch と faster-whisper などを入れます。
# モデル（数百 MB〜1.6 GB）は初めて解析するときに data\ai-models へダウンロードされます。
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$venv = Join-Path $root 'data\ai-venv'
$py = Join-Path $venv 'Scripts\python.exe'

if (-not (Test-Path $py)) {
  $base = (Get-Command python -ErrorAction SilentlyContinue).Source
  if (-not $base) { throw 'Python 3.10 以上が見つかりません。https://www.python.org/ からインストールしてください。' }
  Write-Host "仮想環境を作成: $venv"
  & $base -m venv $venv
}
& $py -m pip install --upgrade pip
Write-Host 'PyTorch（CPU 版）をインストール'
& $py -m pip install torch --index-url https://download.pytorch.org/whl/cpu
Write-Host 'faster-whisper などをインストール'
& $py -m pip install -r (Join-Path $root 'ai\requirements.txt')
Write-Host '完了しました'
