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

# 1. Generate valid Windows .ico from docs/assets/logo.png
$logoPng = Join-Path $repoRoot "docs\assets\logo.png"
$icoOut = Join-Path $stageDir "payload\antigravity.ico"
Add-Type -AssemblyName System.Drawing
if (Test-Path $logoPng) {
    $srcBmp = [System.Drawing.Bitmap]::FromFile($logoPng)
    $resized = New-Object System.Drawing.Bitmap(64, 64)
    $g = [System.Drawing.Graphics]::FromImage($resized)
    $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    $g.DrawImage($srcBmp, 0, 0, 64, 64)
    $g.Dispose()
    $srcBmp.Dispose()

    $msPng = New-Object System.IO.MemoryStream
    $resized.Save($msPng, [System.Drawing.Imaging.ImageFormat]::Png)
    $pngBytes = $msPng.ToArray()
    $msPng.Dispose()
    $resized.Dispose()

    # Write standard PNG-in-ICO header (Vista+/Win10/Win11 native)
    $fs = [System.IO.File]::Create($icoOut)
    $bw = New-Object System.IO.BinaryWriter($fs)
    $bw.Write([UInt16]0)      # reserved
    $bw.Write([UInt16]1)      # type = icon
    $bw.Write([UInt16]1)      # count = 1
    $bw.Write([Byte]64)       # width
    $bw.Write([Byte]64)       # height
    $bw.Write([Byte]0)        # colors
    $bw.Write([Byte]0)        # reserved
    $bw.Write([UInt16]1)      # planes
    $bw.Write([UInt16]32)     # bpp
    $bw.Write([UInt32]$pngBytes.Length)
    $bw.Write([UInt32]22)     # offset to PNG image data
    $bw.Write($pngBytes)
    $bw.Close()
    $fs.Close()
    Write-Host "[OK] Generated antigravity.ico"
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
