# Genesis Tauri exe 빌드 스크립트
# Windows SDK의 RC.EXE가 필요합니다 (Visual Studio Build Tools 포함).

$ErrorActionPreference = "Continue" # 사소한 경고로 빌드가 튕기는 현상 방지
$GenesisRoot = Split-Path -Parent $PSScriptRoot
Set-Location $GenesisRoot

# Rust/Cargo 설치 여부 검사
$cargoPath = Get-Command cargo -ErrorAction SilentlyContinue
$rustcPath = Get-Command rustc -ErrorAction SilentlyContinue

if (-not $cargoPath -or -not $rustcPath) {
    Write-Host ""
    Write-Host "========================================" -ForegroundColor Red
    Write-Host " Build Failed: Rust (cargo) and rustc are required." -ForegroundColor Red
    Write-Host "========================================" -ForegroundColor Red
    Write-Host ""
    Write-Host "To build a Tauri app, you must install the Rust compiler."
    Write-Host "How to install:"
    Write-Host "  1. Visit https://rustup.rs/ and download 'rustup-init.exe'"
    Write-Host "  2. Run the installer and choose the default installation (option 1)"
    Write-Host "  3. After installation, restart your terminal and run again:"
    Write-Host "       npm --prefix genesis run build:genesis"
    Write-Host ""
    exit 1
} else {
    Write-Host "[build-genesis] Checking Rust version:" -ForegroundColor Green
    & rustc --version
}

# Warning for non-ASCII path characters (highly recommended to use English path)
if ($GenesisRoot -match '[^\x00-\x7F]') {
    Write-Host ""
    Write-Host "[build-genesis] WARNING: The project path contains non-ASCII (Korean) characters." -ForegroundColor Yellow
    Write-Host "  Current: $GenesisRoot" -ForegroundColor Yellow
    Write-Host "  Recommendation: Move the project to a purely English path like 'C:\projects\genesis' for stable builds." -ForegroundColor Yellow
    Write-Host ""
    
    # Check write permissions for alternate target directory to avoid MSVC Unicode compile issues
    $targetDir = "C:\genesis-cargo-target"
    $canWriteToC = $true
    try {
        if (-not (Test-Path $targetDir)) {
            $null = New-Item -ItemType Directory -Force -Path $targetDir -ErrorAction Stop
        }
        $testFile = Join-Path $targetDir ".write_test"
        Set-Content -Path $testFile -Value "test" -ErrorAction Stop
        Remove-Item -Path $testFile -ErrorAction SilentlyContinue
    } catch {
        $canWriteToC = $false
    }

    if (-not $canWriteToC) {
        $targetDir = "C:\Users\Public\genesis-cargo-target"
        try {
            if (-not (Test-Path $targetDir)) {
                $null = New-Item -ItemType Directory -Force -Path $targetDir -ErrorAction Stop
            }
        } catch {
            $targetDir = Join-Path $env:USERPROFILE ".genesis-cargo-target"
            $null = New-Item -ItemType Directory -Force -Path $targetDir -ErrorAction SilentlyContinue
        }
    }
    
    $env:CARGO_TARGET_DIR = $targetDir
    Write-Host "[build-genesis] Redirected build target directory set to: $env:CARGO_TARGET_DIR" -ForegroundColor Cyan
}

function Find-RcExe {
    $candidates = @()

    # Windows Kits (가장 흔한 위치)
    $kitsRoot = "${env:ProgramFiles(x86)}\Windows Kits\10\bin"
    if (Test-Path $kitsRoot) {
        $candidates += Get-ChildItem $kitsRoot -Recurse -Filter "rc.exe" -ErrorAction SilentlyContinue |
            Where-Object { $_.FullName -match "\\x64\\rc\.exe$" } |
            Sort-Object FullName -Descending
    }

    # Visual Studio MSVC
    foreach ($root in @(
        "${env:ProgramFiles}\Microsoft Visual Studio",
        "${env:ProgramFiles(x86)}\Microsoft Visual Studio"
    )) {
        if (Test-Path $root) {
            $candidates += Get-ChildItem $root -Recurse -Filter "rc.exe" -ErrorAction SilentlyContinue |
                Where-Object { $_.FullName -match "\\Hostx64\\x64\\rc\.exe$" }
        }
    }

    return $candidates | Select-Object -First 1
}

function Import-VsDevEnvironment {
    $vswhere = "${env:ProgramFiles(x86)}\Microsoft Visual Studio\Installer\vswhere.exe"
    if (-not (Test-Path $vswhere)) { return $false }

    $installPath = & $vswhere -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath 2>$null
    if (-not $installPath) { return $false }

    $devCmd = Join-Path $installPath "Common7\Tools\Launch-VsDevShell.ps1"
    if (Test-Path $devCmd) {
        Write-Host "[build-genesis] Loading Visual Studio Developer Environment..." -ForegroundColor Cyan
        & $devCmd -Arch amd64 -SkipAutomaticLocation | Out-Null
    }

  # Windows SDK Lib/Include 경로 보강 (kernel32.lib 등)
  $kitsRoot = "${env:ProgramFiles(x86)}\Windows Kits\10"
  if (Test-Path $kitsRoot) {
    $sdkVer = Get-ChildItem (Join-Path $kitsRoot "Lib") -Directory -ErrorAction SilentlyContinue |
      Sort-Object Name -Descending | Select-Object -First 1
    if ($sdkVer) {
      $umLib = Join-Path $sdkVer.FullName "um\x64"
      $ucrtLib = Join-Path $sdkVer.FullName "ucrt\x64"
      $umInc = Join-Path $kitsRoot "Include\$($sdkVer.Name)\um"
      $ucrtInc = Join-Path $kitsRoot "Include\$($sdkVer.Name)\ucrt"
      $sharedInc = Join-Path $kitsRoot "Include\$($sdkVer.Name)\shared"
      if (Test-Path $umLib) { $env:LIB = "$umLib;$ucrtLib;$env:LIB" }
      if (Test-Path $umInc) { $env:INCLUDE = "$umInc;$ucrtInc;$sharedInc;$env:INCLUDE" }
    }
  }

    return $true
}

# VS 개발 환경 시도
Import-VsDevEnvironment | Out-Null

$rc = Find-RcExe
if ($rc) {
    $rcDir = $rc.Directory.FullName
    if ($env:PATH -notlike "*$rcDir*") {
        $env:PATH = "$rcDir;$env:PATH"
    }
    $env:RC = $rc.FullName
    $env:RC_x86_64_pc_windows_msvc = $rc.FullName
    Write-Host "[build-genesis] RC.EXE: $($rc.FullName)" -ForegroundColor Green
} else {
    Write-Host ""
    Write-Host "========================================" -ForegroundColor Red
    Write-Host " Build Failed: RC.EXE (Windows SDK) not found" -ForegroundColor Red
    Write-Host "========================================" -ForegroundColor Red
    Write-Host ""
    Write-Host "Tauri exe builds require Visual Studio Build Tools and the Windows SDK."
    Write-Host ""
    Write-Host "How to install:"
    Write-Host "  1. Go to https://visualstudio.microsoft.com/downloads/"
    Write-Host "  2. Download 'Build Tools for Visual Studio'"
    Write-Host "  3. In the installer, check 'Desktop development with C++'"
    Write-Host "  4. After installation, restart your terminal and run again:"
    Write-Host "       npm --prefix genesis run build:genesis"
    Write-Host ""
    exit 1
}

Write-Host "[build-genesis] Starting frontend build..." -ForegroundColor Cyan
Write-Host "  (Vite may take 10-30 seconds after '2248 modules transformed' — please do not interrupt)" -ForegroundColor DarkGray
npm run build
if ($LASTEXITCODE -ne 0) {
    Write-Host "[build-genesis] Frontend build failed!" -ForegroundColor Red
    exit $LASTEXITCODE
}

Write-Host "[build-genesis] Starting Tauri build (this step may take 5-10 minutes)..." -ForegroundColor Cyan
npx tauri build
$exitCode = $LASTEXITCODE

if ($exitCode -ne 0) {
    Write-Host "[build-genesis] Tauri build failed!" -ForegroundColor Red
}

# Copy the exe and bundle folder to the local workspace target directory if CARGO_TARGET_DIR was used
if ($exitCode -eq 0 -and $env:CARGO_TARGET_DIR) {
    $builtExe = Join-Path $env:CARGO_TARGET_DIR "release\tauri-app.exe"
    $builtBundle = Join-Path $env:CARGO_TARGET_DIR "release\bundle"
    $destDir = Join-Path $GenesisRoot "src-tauri\target\release"
    if (Test-Path $builtExe) {
        New-Item -ItemType Directory -Force -Path $destDir | Out-Null
        Copy-Item $builtExe (Join-Path $destDir "tauri-app.exe") -Force
        Write-Host "[build-genesis] Executable copy completed: $destDir\tauri-app.exe" -ForegroundColor Green
    }
    if (Test-Path $builtBundle) {
        $destBundle = Join-Path $destDir "bundle"
        if (-not (Test-Path $destBundle)) {
            New-Item -ItemType Directory -Force -Path $destBundle | Out-Null
        }
        Copy-Item "$builtBundle\*" $destBundle -Recurse -Force
        Write-Host "[build-genesis] Installer bundle copy completed: $destBundle" -ForegroundColor Green
    }
}

exit $exitCode
