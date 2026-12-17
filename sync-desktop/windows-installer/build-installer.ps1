# Builds a completely self-contained Windows desktop app installer:
#   dist/AntigravitySync-Setup.exe
# Bundles node.exe + sync-desktop + AntigravitySync.exe (tray + standalone window) + Uninstall.exe.
$ErrorActionPreference = "Stop"

$installerDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$syncDesktopDir = Split-Path -Parent $installerDir
$repoRoot = Split-Path -Parent $syncDesktopDir
$distDir = Join-Path $repoRoot "dist"
$stageDir = Join-Path $repoRoot "build\win_installer_stage"

$csc = "C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe"
if (-not (Test-Path $csc)) { throw "C# compiler not found at $csc" }

$nodeExe = (Get-Command node -ErrorAction Stop).Source
Write-Host "[*] Using Node runtime: $nodeExe"

if (Test-Path $stageDir) { Remove-Item -Recurse -Force $stageDir }
New-Item -ItemType Directory -Force -Path $distDir, "$stageDir\payload\app", "$stageDir\payload\runtime" | Out-Null

# 1. Generate crisp multi-resolution Windows .ico (16..256 px) + UI icon.png / favicon.ico
$genIconScript = Join-Path $installerDir "generate-icon.ps1"
$icoOut = Join-Path $stageDir "payload\antigravity.ico"
if (Test-Path $genIconScript) {
    # Ensure sync-desktop/ui/favicon.ico & icon.png are freshly up to date first
    & $genIconScript
    if (-not (Test-Path (Join-Path $syncDesktopDir "ui\favicon.ico"))) { throw "Failed generating UI icons" }
    Copy-Item (Join-Path $syncDesktopDir "ui\favicon.ico") $icoOut -Force
    Write-Host "[OK] Staged multi-resolution antigravity.ico"
}

$iconFlag = if (Test-Path $icoOut) { "/win32icon:`"$icoOut`"" } else { "" }

# 2. Compile AntigravitySync.exe (tray + standalone Edge/Chrome app-mode launcher)
$launcherExe = Join-Path $stageDir "payload\AntigravitySync.exe"
Write-Host "[*] Compiling AntigravitySync.exe..."
& $csc /nologo /target:winexe /optimize+ /out:$launcherExe $iconFlag `
    /r:System.Windows.Forms.dll /r:System.Drawing.dll `
    (Join-Path $installerDir "AntigravitySyncLauncher.cs")
if ($LASTEXITCODE -ne 0) { throw "Failed compiling AntigravitySync.exe" }

# 3. Compile Uninstall.exe
$uninstallExe = Join-Path $stageDir "payload\Uninstall.exe"
Write-Host "[*] Compiling Uninstall.exe..."
& $csc /nologo /target:winexe /optimize+ /out:$uninstallExe $iconFlag `
    /r:System.Windows.Forms.dll `
    (Join-Path $installerDir "Uninstall.cs")
if ($LASTEXITCODE -ne 0) { throw "Failed compiling Uninstall.exe" }

# 4. Stage sync-desktop app files + bundled node.exe (works on ANY PC even without Node installed!)
Copy-Item $nodeExe (Join-Path $stageDir "payload\runtime\node.exe") -Force
Copy-Item (Join-Path $syncDesktopDir "package.json") (Join-Path $stageDir "payload\app\package.json") -Force
Copy-Item (Join-Path $syncDesktopDir "bin") (Join-Path $stageDir "payload\app\bin") -Recurse -Force
Copy-Item (Join-Path $syncDesktopDir "lib") (Join-Path $stageDir "payload\app\lib") -Recurse -Force
Copy-Item (Join-Path $syncDesktopDir "ui") (Join-Path $stageDir "payload\app\ui") -Recurse -Force

# 5. Zip payload into payload.zip
$payloadZip = Join-Path $stageDir "payload.zip"
Write-Host "[*] Compressing standalone app payload..."
Add-Type -AssemblyName System.IO.Compression.FileSystem
[System.IO.Compression.ZipFile]::CreateFromDirectory((Join-Path $stageDir "payload"), $payloadZip, [System.IO.Compression.CompressionLevel]::Optimal, $false)
$zipMb = [math]::Round((Get-Item $payloadZip).Length / 1MB, 2)
Write-Host "[OK] Created payload.zip ($zipMb MB)"

# 6. Compile single-file self-contained AntigravitySync-Setup.exe with embedded payload.zip
$setupExe = Join-Path $distDir "AntigravitySync-Setup.exe"
Write-Host "[*] Compiling AntigravitySync-Setup.exe..."
& $csc /nologo /target:winexe /optimize+ /out:$setupExe $iconFlag `
    /r:System.Windows.Forms.dll /r:System.Drawing.dll /r:System.IO.Compression.dll /r:System.IO.Compression.FileSystem.dll /r:Microsoft.CSharp.dll `
    "/resource:$payloadZip,payload.zip" `
    (Join-Path $installerDir "SetupInstaller.cs")
if ($LASTEXITCODE -ne 0) { throw "Failed compiling AntigravitySync-Setup.exe" }

$finalMb = [math]::Round((Get-Item $setupExe).Length / 1MB, 2)
Write-Host "============================================================"
Write-Host "  SUCCESS! Built standalone Windows installer:"
Write-Host "  $setupExe ($finalMb MB)"
Write-Host "============================================================"
