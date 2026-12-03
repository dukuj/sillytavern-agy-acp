# AGY ACP Bridge Windows 一键安装脚本 (PowerShell)
$ErrorActionPreference = 'Stop'

$RepoUrl = if ($env:AGY_ACP_REPO) { $env:AGY_ACP_REPO } else { 'https://github.com/dukuj/sillytavern-agy-acp.git' }
$DefaultDir = Join-Path $HOME 'sillytavern-agy-acp'
$Port = if ($env:AGY_ACP_PORT) { $env:AGY_ACP_PORT } else { '8770' }

Write-Host '========================================' -ForegroundColor Cyan
Write-Host '  AGY ACP Bridge Windows 一键安装器 v1.3.0' -ForegroundColor Cyan
Write-Host '========================================' -ForegroundColor Cyan

# 1. 检查 Node.js >= 20
$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeCmd) {
    Write-Host '[ERROR] 未检测到 Node.js，请先从 https://nodejs.org/ 安装 Node.js 20+ 后重试。' -ForegroundColor Red
    exit 1
}
$nodeVer = (& node -p "process.versions.node.split('.')[0]").Trim()
if ([int]$nodeVer -lt 20) {
    Write-Host "[ERROR] 当前 Node.js 版本过低 (v$(& node -v))，请升级到 >= 20。" -ForegroundColor Red
    exit 1
}
Write-Host "[OK] Node.js $(& node -v)" -ForegroundColor Green

# 2. 检查或安装 agy CLI
$agyDefault = Join-Path $env:LOCALAPPDATA 'agy\bin\agy.exe'
$agyCmd = Get-Command agy -ErrorAction SilentlyContinue
if (-not $agyCmd -and -not (Test-Path $agyDefault)) {
    Write-Host '[INFO] 未检测到 agy CLI，正在运行官方安装脚本...' -ForegroundColor Yellow
    Invoke-RestMethod https://antigravity.google/cli/install.ps1 | Invoke-Expression
}
Write-Host '[OK] agy CLI 已就绪' -ForegroundColor Green

# 3. 选择模式
Write-Host ''
Write-Host '请选择安装模式：'
Write-Host '  1) SillyTavern 服务端插件模式（自动装入 plugins\agy-acp，随酒馆自动启停）'
Write-Host '  2) 独立运行模式（生成双击即用的 start-agy-acp.bat + Web 控制台）'
$choice = Read-Host '请输入 [1/2] (默认 1)'
if ([string]::IsNullOrWhiteSpace($choice)) { $choice = '1' }

if ($choice -eq '1') {
    $stDir = Read-Host '请输入本地 SillyTavern 根目录路径 (例如 D:\SillyTavern)'
    if (-not (Test-Path $stDir)) {
        Write-Host "[ERROR] 目录不存在: $stDir" -ForegroundColor Red
        exit 1
    }
    $target = Join-Path $stDir 'plugins\agy-acp'
    if (Test-Path (Join-Path $target '.git')) {
        & git -C $target pull --ff-only
    } else {
        New-Item -ItemType Directory -Force -Path (Join-Path $stDir 'plugins') | Out-Null
        & git clone $RepoUrl $target
    }
    $cfgFile = Join-Path $stDir 'config.yaml'
    if (Test-Path $cfgFile) {
        $raw = Get-Content $cfgFile -Raw
        if ($raw -match '(?m)^enableServerPlugins:\s*false') {
            $raw = $raw -replace '(?m)^enableServerPlugins:\s*false', 'enableServerPlugins: true'
            Set-Content -Path $cfgFile -Value $raw -NoNewline -Encoding UTF8
            Write-Host '[OK] 已自动在 config.yaml 中开启 enableServerPlugins: true' -ForegroundColor Green
        }
    }
    Write-Host ''
    Write-Host "[OK] 插件已安装到: $target" -ForegroundColor Green
    Write-Host "请确保已运行 'agy' 完成登录，然后重启 SillyTavern。" -ForegroundColor Cyan
    Write-Host "酒馆自定义 OpenAI 端点填: http://127.0.0.1:$Port/v1" -ForegroundColor Cyan
    exit 0
}

# 独立模式
if (Test-Path (Join-Path $DefaultDir '.git')) {
    & git -C $DefaultDir pull --ff-only
} else {
    & git clone $RepoUrl $DefaultDir
}

$batPath = Join-Path $DefaultDir 'start-agy-acp.bat'
$batContent = @"
@echo off
chcp 65001 >nul
echo [AGY ACP Bridge] 启动中...
echo Web 控制台: http://127.0.0.1:$Port/
echo 酒馆自定义端点: http://127.0.0.1:$Port/v1
start "" http://127.0.0.1:$Port/
node "%~dp0standalone.js"
pause
"@
Set-Content -Path $batPath -Value $batContent -Encoding ASCII

Write-Host ''
Write-Host '========================================' -ForegroundColor Green
Write-Host "  独立模式安装完成: $DefaultDir" -ForegroundColor Green
Write-Host "  双击启动脚本: $batPath" -ForegroundColor Cyan
Write-Host "  Web 控制台:   http://127.0.0.1:$Port/" -ForegroundColor Cyan
Write-Host "  酒馆端点:     http://127.0.0.1:$Port/v1" -ForegroundColor Cyan
Write-Host '========================================' -ForegroundColor Green
