#!/usr/bin/env pwsh
# MyAgents Windows 正式发布构建脚本
# 构建 NSIS 安装包和便携版 ZIP
# 支持 Windows x64

param(
    [switch]$SkipTypeCheck,
    [switch]$SkipPortable
)

$ErrorActionPreference = "Stop"
$PSNativeCommandUseErrorActionPreference = $false
$BuildSuccess = $false

try {
    $ProjectDir = Split-Path -Parent $MyInvocation.MyCommand.Path
    Set-Location $ProjectDir
    . (Join-Path $ProjectDir 'scripts\windows-build-environment.ps1')

    # 读取版本号
    $TauriConf = Get-Content "src-tauri\tauri.conf.json" -Raw | ConvertFrom-Json
    $Version = $TauriConf.version
    $TauriConfPath = Join-Path $ProjectDir "src-tauri\tauri.conf.json"
    $EnvFile = Join-Path $ProjectDir ".env"

    Write-Host ""
    Write-Host "=========================================" -ForegroundColor Cyan
    Write-Host "  MyAgents Windows 发布构建" -ForegroundColor Green
    Write-Host "  Version: $Version" -ForegroundColor Blue
    Write-Host "=========================================" -ForegroundColor Cyan
    Write-Host ""

    # ========================================
    # 加载环境变量
    # ========================================
    Write-Host "[1/7] 加载环境配置..." -ForegroundColor Blue

    if (Test-Path $EnvFile) {
        # 加载 .env (支持行内注释)
        Get-Content $EnvFile | ForEach-Object {
            if ($_ -match '^([^#=]+)=(.*)$') {
                $name = $Matches[1].Trim()
                $value = $Matches[2].Trim()

                # 处理带引号的值（提取引号内的内容，忽略引号外的注释）
                if ($value -match '^"([^"]*)"' -or $value -match "^'([^']*)'") {
                    $value = $Matches[1]
                } else {
                    # 无引号的值，移除行内注释
                    $value = $value -replace '\s+#.*$', ''
                    $value = $value.Trim()
                }

                [Environment]::SetEnvironmentVariable($name, $value, "Process")
            }
        }
        Write-Host "  OK - 已加载 .env" -ForegroundColor Green
    }
    else {
        Write-Host "  警告: .env 文件不存在，将使用默认配置" -ForegroundColor Yellow
    }

    if ([string]::IsNullOrWhiteSpace($env:TAURI_SIGNING_PRIVATE_KEY)) {
        throw "TAURI_SIGNING_PRIVATE_KEY 未设置，请在 .env 中配置更新签名私钥"
    }
    Write-Host "  OK - Tauri 签名私钥已配置" -ForegroundColor Green
    Write-Host ""

    # ========================================
    # 检查统计上报配置 (VITE_ANALYTICS_*)
    # ========================================
    # 埋点是编译期 gate：isAnalyticsEnabled() 要求 VITE_ANALYTICS_ENABLED=true 且
    # API_KEY / ENDPOINT 非空 (src/renderer/analytics/config.ts)。.env 是 gitignored，
    # 不会随 git checkout 过来——若这台 Windows 构建机没填好 .env，Vite 会把这三个变量
    # 编译成空字符串，整个 Windows 包**完全不上报统计**，平台分布看板里 Windows 凭空消失。
    Write-Host "[1.5/7] 检查统计上报配置..." -ForegroundColor Blue
    $AnalyticsEnabled = [Environment]::GetEnvironmentVariable("VITE_ANALYTICS_ENABLED", "Process")
    $AnalyticsKey = [Environment]::GetEnvironmentVariable("VITE_ANALYTICS_API_KEY", "Process")
    $AnalyticsEndpoint = [Environment]::GetEnvironmentVariable("VITE_ANALYTICS_ENDPOINT", "Process")
    $AnalyticsOn = ($AnalyticsEnabled -eq "true") `
        -and -not [string]::IsNullOrWhiteSpace($AnalyticsKey) `
        -and -not [string]::IsNullOrWhiteSpace($AnalyticsEndpoint)
    if ($AnalyticsOn) {
        Write-Host "  OK - 统计上报已启用 (endpoint=$AnalyticsEndpoint)" -ForegroundColor Green
    }
    else {
        Write-Host ""
        Write-Host "=========================================" -ForegroundColor Yellow
        Write-Host "  警告: 统计上报未启用 (VITE_ANALYTICS_* 缺失或为空)" -ForegroundColor Yellow
        Write-Host "  此 Windows 构建将不会上报任何统计事件！" -ForegroundColor Yellow
        Write-Host "  → 平台分布看板里 Windows 用户会凭空消失。" -ForegroundColor Yellow
        Write-Host "  官方发版请确认本机 .env 已配置:" -ForegroundColor Yellow
        Write-Host "    VITE_ANALYTICS_ENABLED=true" -ForegroundColor Yellow
        Write-Host "    VITE_ANALYTICS_API_KEY=<key>" -ForegroundColor Yellow
        Write-Host "    VITE_ANALYTICS_ENDPOINT=<url>" -ForegroundColor Yellow
        Write-Host "  (Fork / 自建无需上报可忽略本提示。)" -ForegroundColor Yellow
        Write-Host "=========================================" -ForegroundColor Yellow
        Write-Host ""
        $continueAnalytics = Read-Host "是否继续构建? (Y/n)"
        if ($continueAnalytics -eq "n" -or $continueAnalytics -eq "N") {
            Write-Host "构建已取消" -ForegroundColor Red
            throw "用户取消构建"
        }
    }
    Write-Host ""

    # ========================================
    # 检查依赖
    # ========================================
    Write-Host "[2/7] 检查依赖..." -ForegroundColor Blue

    function Get-CargoBinPath {
        if ($env:CARGO_HOME) {
            return (Join-Path $env:CARGO_HOME "bin")
        }
        return (Join-Path $env:USERPROFILE ".cargo\bin")
    }

    function Refresh-ProcessPath {
        $cargoBin = Get-CargoBinPath
        $pathValues = @(
            [Environment]::GetEnvironmentVariable("Path", "Process"),
            [Environment]::GetEnvironmentVariable("Path", "Machine"),
            [Environment]::GetEnvironmentVariable("Path", "User"),
            $cargoBin
        )

        $seen = @{}
        $segments = @()
        foreach ($pathValue in $pathValues) {
            if ([string]::IsNullOrWhiteSpace($pathValue)) { continue }
            foreach ($part in ($pathValue -split ';')) {
                $trimmed = $part.Trim()
                if ([string]::IsNullOrWhiteSpace($trimmed)) { continue }
                $key = $trimmed.TrimEnd('\').ToLowerInvariant()
                if (-not $seen.ContainsKey($key)) {
                    $seen[$key] = $true
                    $segments += $trimmed
                }
            }
        }

        $env:Path = ($segments -join ';')
    }

    function Test-Command {
        param([string]$Command, [string]$HelpUrl)
        Refresh-ProcessPath
        & cmd.exe /d /s /c "$Command >NUL 2>NUL"
        if ($LASTEXITCODE -eq 0) {
            return $true
        }
        Write-Host "  X - $Command 未安装" -ForegroundColor Red
        Write-Host "      请安装: $HelpUrl" -ForegroundColor Yellow
        return $false
    }

    Refresh-ProcessPath
    $depOk = $true
    if (-not (Test-Command "rustup --version" "https://rustup.rs")) { $depOk = $false }
    if (-not (Test-Command "cmake --version" "https://cmake.org/download/")) { $depOk = $false }

    # Rust toolchain/components/target 必须与 rust-toolchain.toml 和 CI 对齐。
    if ($depOk) {
        try {
            & "$ProjectDir\scripts\ensure_rust_toolchain.ps1" -Targets @("x86_64-pc-windows-msvc")
        } catch {
            Write-Host "  Rust toolchain 准备失败: $_" -ForegroundColor Red
            $depOk = $false
        }
    }

    if ($depOk) {
        if (-not (Test-Command "rustc --version" "https://rustup.rs")) { $depOk = $false }
        if (-not (Test-Command "cargo --version" "https://rustup.rs")) { $depOk = $false }
    }

    if (-not $depOk) {
        throw "请先安装缺失的依赖"
    }

    Initialize-MsvcBuildEnvironment

    # Use the pinned runtime for all Node-based release tasks, including preflight.
    & "$ProjectDir\scripts\download_nodejs.ps1"
    Use-BundledNodeBuildTools -ProjectDir $ProjectDir

    # ========================================
    # 版本同步检查
    # ========================================
    $PkgJson = Get-Content "package.json" -Raw | ConvertFrom-Json
    $PkgVersion = $PkgJson.version

    $CargoToml = Get-Content "src-tauri\Cargo.toml" -Raw
    $CargoVersionMatch = [regex]::Match($CargoToml, 'version = "([^"]+)"')
    $CargoVersion = if ($CargoVersionMatch.Success) { $CargoVersionMatch.Groups[1].Value } else { "" }

    if ($PkgVersion -ne $Version -or $PkgVersion -ne $CargoVersion) {
        Write-Host "版本号不一致:" -ForegroundColor Yellow
        Write-Host "  package.json:    $PkgVersion" -ForegroundColor Cyan
        Write-Host "  tauri.conf.json: $Version" -ForegroundColor Cyan
        Write-Host "  Cargo.toml:      $CargoVersion" -ForegroundColor Cyan
        Write-Host ""
        $sync = Read-Host "是否同步版本号到 $PkgVersion? (y/N)"
        if ($sync -eq "y" -or $sync -eq "Y") {
            & node "$ProjectDir\scripts\sync-version.js"
            if ($LASTEXITCODE -ne 0) { throw "版本同步失败" }
            $Version = $PkgVersion
            Write-Host ""
        }
    }

    # The prepare owner is the only source of target/cache-specific native
    # prerequisites. Check before installing dependencies or preparing target resources.
    Write-Host "  检查原生推理构建依赖..." -ForegroundColor Cyan
    & node "$ProjectDir\scripts\prepare-native-inference.mjs" "x86_64-pc-windows-msvc" --check-prerequisites
    if ($LASTEXITCODE -ne 0) {
        throw "原生推理构建依赖不完整，请按上方提示安装后重试"
    }
    Write-Host "  OK - 原生推理构建依赖检查完成" -ForegroundColor Green
    Write-Host ""

    # ========================================
    # 验证 CSP 配置（不再覆盖）
    # ========================================
    Write-Host "[3/7] 验证 CSP 配置..." -ForegroundColor Blue

    $conf = Get-Content $TauriConfPath -Raw | ConvertFrom-Json
    $currentCsp = $conf.app.security.csp

    # 验证关键 CSP 指令是否存在
    $requiredCspParts = @(
        "http://ipc.localhost",
        "asset:",
        "https://download.myagents.io"
    )

    $missingParts = @()
    foreach ($part in $requiredCspParts) {
        if ($currentCsp -notlike "*$part*") {
            $missingParts += $part
        }
    }

    # 特殊验证: connect-src 指令必须包含 http://ipc.localhost (Windows Tauri IPC 关键)
    # connect-src 是管 fetch/XHR/WebSocket 的标准 CSP 指令；Windows Tauri IPC 走
    # Fetch API 打到 http://ipc.localhost，必须由 connect-src 放行。（旧版校验的
    # 是非标准指令 fetch-src——WebKit/WebView2 都忽略它、只在 console 报
    # "Unrecognized"，已从 CSP 移除；真正生效的一直是 connect-src。）
    if ($currentCsp -match "connect-src\s+([^;]+)") {
        $connectSrcDirective = $matches[1]
        if ($connectSrcDirective -notlike "*http://ipc.localhost*") {
            $missingParts += "connect-src 缺少 http://ipc.localhost (Windows 必需)"
        }
    } else {
        $missingParts += "connect-src 指令"
    }

    if ($missingParts.Count -gt 0) {
        Write-Host "  错误: CSP 配置不符合 Windows 要求:" -ForegroundColor Red
        $missingParts | ForEach-Object { Write-Host "    - $_" -ForegroundColor Red }
        Write-Host ""
        Write-Host "  Windows Tauri IPC 需要 connect-src 包含 http://ipc.localhost" -ForegroundColor Yellow
        Write-Host "  请检查 tauri.conf.json 中的 CSP 配置" -ForegroundColor Yellow
        Write-Host ""
        throw "CSP 配置不完整，无法在 Windows 上正常运行"
    } else {
        Write-Host "  OK - CSP 配置完整 (包含 Windows IPC 支持)" -ForegroundColor Green
    }
    Write-Host ""

    Get-GitInstaller -ProjectDir $ProjectDir
    Get-VCRuntime -ProjectDir $ProjectDir

    Write-Host "  安装锁定的 Node.js 项目依赖..." -ForegroundColor Cyan
    & npm ci --no-audit --no-fund
    if ($LASTEXITCODE -ne 0) { throw "Node.js 项目依赖安装失败" }
    & node "$ProjectDir\scripts\verify-claude-sdk-wrapper.mjs"
    if ($LASTEXITCODE -ne 0) { throw "Claude Agent SDK wrapper 校验失败" }
    Write-Host ""

    # ========================================
    # TypeScript 类型检查
    # ========================================
    if (-not $SkipTypeCheck) {
        Write-Host "[4/7] TypeScript 类型检查..." -ForegroundColor Blue
        & npm run typecheck
        if ($LASTEXITCODE -ne 0) {
            throw "TypeScript 检查失败，请修复后重试"
        }
        Write-Host "  OK - TypeScript 检查通过" -ForegroundColor Green
        Write-Host ""
    }
    else {
        Write-Host "[4/7] 跳过 TypeScript 类型检查" -ForegroundColor Yellow
        Write-Host ""
    }

    & node "$ProjectDir\scripts\integrated-runtimes\prepare-dsh-runtime.mjs" --source release --target win32-x64
    if ($LASTEXITCODE -ne 0) { throw "MyAgents-dsh Release 准备失败" }

    # ========================================
    # 清理旧构建（包括缓存的 resources）
    # ========================================
    Write-Host "[准备] 清理旧构建..." -ForegroundColor Blue

    # 杀死残留进程（避免文件锁定）
    $appProcesses = Get-Process | Where-Object { $_.ProcessName -eq "MyAgents" }

    if ($appProcesses) {
        $appProcesses | Stop-Process -Force -ErrorAction SilentlyContinue
        Write-Host "  清理了 $($appProcesses.Count) 个 MyAgents 进程" -ForegroundColor Gray
    }

    # 验证进程清理完成（最多等待 2 秒）
    $maxWait = 20  # 20 * 100ms = 2s
    $waited = 0
    while ($waited -lt $maxWait) {
        $remainingApp = Get-Process -Name "MyAgents" -ErrorAction SilentlyContinue
        if (-not $remainingApp) {
            break
        }
        Start-Sleep -Milliseconds 100
        $waited++
    }

    if ($waited -gt 0) {
        Write-Host "  进程清理验证完成 (耗时 $($waited * 100)ms)" -ForegroundColor Gray
    }

    # 清理构建输出目录
    $dirsToClean = @(
        @{ Path = "dist"; Name = "前端构建输出" },
        @{ Path = "src-tauri\target\x86_64-pc-windows-msvc\release\bundle"; Name = "打包输出" },
        @{ Path = "src-tauri\target\x86_64-pc-windows-msvc\release\resources"; Name = "resources 缓存 (CRITICAL)" }
    )

    foreach ($dir in $dirsToClean) {
        if (Test-Path $dir.Path) {
            try {
                Remove-Item -Recurse -Force $dir.Path -ErrorAction Stop
                Write-Host "  已清理: $($dir.Name)" -ForegroundColor Gray
            } catch {
                Write-Host "  警告: 清理 $($dir.Name) 失败: $_" -ForegroundColor Yellow
                Write-Host "  路径: $($dir.Path)" -ForegroundColor Yellow
                # 不抛出异常，继续构建
            }
        }
    }

    Write-Host "  OK - 清理完成（含 resources 缓存）" -ForegroundColor Green
    Write-Host ""

    # ========================================
    # 构建前端和服务端
    # ========================================
    Write-Host "[5/7] 构建前端和服务端..." -ForegroundColor Blue

    # Build assets once; disable only this invocation's Tauri hook.
    $env:NODE_OPTIONS = "--max-old-space-size=4096"
    & npm run build:assets
    if ($LASTEXITCODE -ne 0) { throw "前端和运行时资源构建失败" }
    $buildAssetsConfig = Join-Path ([System.IO.Path]::GetTempPath()) "myagents-assets-$PID.json"
    Set-Content -Path $buildAssetsConfig -Value '{"build":{"beforeBuildCommand":null}}' -Encoding utf8

    # 填充 tsx-runtime（Plugin Bridge 走绝对路径 --import）—— Windows 当前
    # 仅 x64 构建；将来加 arm64 时把 --cpu 参数化。
    Write-Host "  填充 tsx-runtime (win32-x64)..." -ForegroundColor Cyan
    & npm run build:tsx-runtime -- win32 x64
    if ($LASTEXITCODE -ne 0) { throw "tsx-runtime 填充失败" }
    Write-Host "    OK - tsx-runtime 就绪" -ForegroundColor Green

    # 拷贝 Claude Agent SDK native binary（0.2.113+ 取代 cli.js 分发模式）
    # Windows 默认构建 x64；arm64 需另行处理（本脚本目前仅 x64）
    Write-Host "  拷贝 Claude native binary (win32-x64)..." -ForegroundColor Cyan
    $sdkTriple = "win32-x64"
    node "$ProjectDir\scripts\prepare-cliproxy.mjs" win32-x64
    if ($LASTEXITCODE -ne 0) { throw "CLIProxy 内置资源准备失败" }
    & "$ProjectDir\scripts\ensure_claude_sdk_package.ps1" -Arch x64 -Stage
    Write-Host "    OK - Claude native binary 就绪 ($sdkTriple)" -ForegroundColor Green

    & npm run build:sharp-runtime -- win32 x64
    if ($LASTEXITCODE -ne 0) { throw "sharp Windows 资源准备失败" }

    Write-Host "  OK - 前端和服务端构建完成" -ForegroundColor Green
    Write-Host ""

    # ========================================
    # 构建 Tauri 应用
    # ========================================
    Write-Host "[6/7] 构建 Tauri 应用 (Release)..." -ForegroundColor Blue
    Write-Host "  这可能需要几分钟，请耐心等待..." -ForegroundColor Yellow

    Write-Host "  准备离线文档与语音推理资源..." -ForegroundColor Cyan
    & node "$ProjectDir\scripts\prepare-cuse-bundle.mjs" "x86_64-pc-windows-msvc"
    if ($LASTEXITCODE -ne 0) { throw "Cuse Skill+CLI preparation failed" }
    & node "$ProjectDir\scripts\prepare-native-inference.mjs" "x86_64-pc-windows-msvc"
    if ($LASTEXITCODE -ne 0) { throw "原生推理资源准备失败" }

    & npm run tauri:build:prepared -- --target x86_64-pc-windows-msvc --config src-tauri/tauri.windows.conf.json --config $buildAssetsConfig
    if ($LASTEXITCODE -ne 0) {
        throw "Tauri 构建失败"
    }

    Write-Host "  OK - Tauri 构建完成" -ForegroundColor Green
    Write-Host ""

    # ========================================
    # 创建便携版 ZIP
    # ========================================
    if (-not $SkipPortable) {
        Write-Host "[6.5/7] 创建便携版 ZIP..." -ForegroundColor Blue

        $targetDir = "src-tauri\target\x86_64-pc-windows-msvc\release"
        $nsisDir = "$targetDir\bundle\nsis"
        # Cargo package name is `myagents` (lowercase), so Tauri's main binary is
        # myagents.exe — NOT MyAgents.exe (that's only the productName / shortcut).
        # The old MyAgents.exe path worked by luck on case-insensitive NTFS; use the
        # real name so this stays correct on case-sensitive filesystems too.
        $exePath = "$targetDir\myagents.exe"

        if (Test-Path $exePath) {
            $portableDir = Join-Path $targetDir "portable"
            $zipName = "MyAgents_${Version}_x86_64-portable.zip"
            $zipPath = Join-Path $nsisDir $zipName

            if (Test-Path $portableDir) {
                Remove-Item -Recurse -Force $portableDir
            }
            New-Item -ItemType Directory -Path $portableDir -Force | Out-Null

            Copy-Item $exePath $portableDir -Force

            # Copy VC++ Runtime DLLs for portable version (app-local deployment)
            foreach ($dll in @("vcruntime140.dll", "vcruntime140_1.dll")) {
                $dllSrc = Join-Path "src-tauri\resources" $dll
                if (Test-Path $dllSrc) {
                    Copy-Item $dllSrc $portableDir -Force
                }
            }

            $resourcesSource = Join-Path $targetDir "resources"
            if (Test-Path $resourcesSource) {
                Copy-Item $resourcesSource $portableDir -Recurse -Force
            }

            if (Test-Path $zipPath) {
                Remove-Item -Force $zipPath
            }
            Compress-Archive -Path "$portableDir\*" -DestinationPath $zipPath -Force

            Remove-Item -Recurse -Force $portableDir

            Write-Host "  OK - 便携版 ZIP: $zipName" -ForegroundColor Green
        }
        else {
            Write-Host "  警告: 未找到 myagents.exe，跳过便携版创建" -ForegroundColor Yellow
        }
        Write-Host ""
    }

    # ========================================
    # 显示构建产物
    # ========================================
    Write-Host "[7/7] 输出构建产物..." -ForegroundColor Blue
    $bundleDir = "src-tauri\target\x86_64-pc-windows-msvc\release\bundle"
    $nsisDir = Join-Path $bundleDir "nsis"

    Write-Host "=========================================" -ForegroundColor Green
    Write-Host "  构建成功!" -ForegroundColor Green
    Write-Host "=========================================" -ForegroundColor Green
    Write-Host ""
    Write-Host "  版本: $Version" -ForegroundColor Cyan
    Write-Host ""
    Write-Host "  构建产物:" -ForegroundColor Blue

    $nsisFiles = Get-ChildItem -Path $nsisDir -Filter "*.exe" -ErrorAction SilentlyContinue
    foreach ($file in $nsisFiles) {
        $size = "{0:N2} MB" -f ($file.Length / 1MB)
        Write-Host "    NSIS: $($file.Name) ($size)" -ForegroundColor Cyan
    }

    $zipFiles = Get-ChildItem -Path $nsisDir -Filter "*portable*.zip" -ErrorAction SilentlyContinue
    foreach ($file in $zipFiles) {
        $size = "{0:N2} MB" -f ($file.Length / 1MB)
        Write-Host "    ZIP:  $($file.Name) ($size)" -ForegroundColor Cyan
    }

    $tarFiles = Get-ChildItem -Path $nsisDir -Filter "*.nsis.zip" -ErrorAction SilentlyContinue
    foreach ($file in $tarFiles) {
        $size = "{0:N2} MB" -f ($file.Length / 1MB)
        Write-Host "    更新包: $($file.Name) ($size)" -ForegroundColor Cyan
    }

    Write-Host ""
    Write-Host "  输出目录:" -ForegroundColor Blue
    Write-Host "    $nsisDir" -ForegroundColor Cyan
    Write-Host ""

    $sigFiles = Get-ChildItem -Path $nsisDir -Filter "*.sig" -ErrorAction SilentlyContinue
    if ($sigFiles) {
        Write-Host "  OK - 自动更新签名已生成" -ForegroundColor Green
    }
    else {
        Write-Host "  警告: 未在输出目录找到自动更新签名 (.sig)" -ForegroundColor Yellow
    }

    Write-Host ""
    Write-Host "后续步骤:" -ForegroundColor Blue
    Write-Host "  1. 测试安装包" -ForegroundColor White
    Write-Host "  2. 运行 .\publish_windows.ps1 发布到 R2" -ForegroundColor White
    Write-Host ""

    $BuildSuccess = $true

} catch {
    Write-Host ""
    Write-Host "=========================================" -ForegroundColor Red
    Write-Host "  构建失败!" -ForegroundColor Red
    Write-Host "=========================================" -ForegroundColor Red
    Write-Host ""
    Write-Host "错误: $_" -ForegroundColor Red
    Write-Host ""
    if ($_.InvocationInfo.PositionMessage) {
        Write-Host "位置: $($_.InvocationInfo.PositionMessage)" -ForegroundColor Yellow
    }
    Write-Host ""

} finally {
    if ($buildAssetsConfig -and (Test-Path $buildAssetsConfig)) { Remove-Item $buildAssetsConfig -Force }
}

Write-Host ""
if ($BuildSuccess) {
    Write-Host "按回车键退出..." -ForegroundColor Cyan
} else {
    Write-Host "按回车键退出..." -ForegroundColor Yellow
}
Read-Host
if (-not $BuildSuccess) {
    exit 1
}
