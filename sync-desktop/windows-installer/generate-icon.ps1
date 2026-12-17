# Generates crisp multi-resolution Antigravity Sync icons from docs/assets/logo.png:
#   - sync-desktop/ui/icon.png (256x256 rounded dark-glass squircle with vibrant Antigravity logo)
#   - sync-desktop/ui/favicon.ico (multi-resolution 16, 24, 32, 48, 64, 128, 256 PNG-in-ICO)
# Optional -OutIco / -OutPng overrides let build-installer.ps1 write directly to staging too.
param(
    [string]$OutIco = "",
    [string]$OutPng = ""
)

$ErrorActionPreference = "Stop"

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$syncDesktopDir = Split-Path -Parent $scriptDir
$repoRoot = Split-Path -Parent $syncDesktopDir
$logoPng = Join-Path $repoRoot "docs\assets\logo.png"

if (-not $OutIco) { $OutIco = Join-Path $syncDesktopDir "ui\favicon.ico" }
if (-not $OutPng) { $OutPng = Join-Path $syncDesktopDir "ui\icon.png" }

if (-not (Test-Path $logoPng)) { throw "Source logo not found: $logoPng" }

Add-Type -AssemblyName System.Drawing

function New-RoundedRectPath([float]$x, [float]$y, [float]$w, [float]$h, [float]$r) {
    $d = $r * 2.0
    $path = New-Object System.Drawing.Drawing2D.GraphicsPath
    $path.AddArc($x, $y, $d, $d, 180, 90)
    $path.AddArc($x + $w - $d, $y, $d, $d, 270, 90)
    $path.AddArc($x + $w - $d, $y + $h - $d, $d, $d, 0, 90)
    $path.AddArc($x, $y + $h - $d, $d, $d, 90, 90)
    $path.CloseFigure()
    return $path
}

function Render-IconFrame([System.Drawing.Bitmap]$srcCrop, [int]$size) {
    $bmp = New-Object System.Drawing.Bitmap($size, $size, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
    $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
    $g.CompositingQuality = [System.Drawing.Drawing2D.CompositingQuality]::HighQuality
    $g.Clear([System.Drawing.Color]::Transparent)

    $pad = [float]([math]::Max(0.5, $size * 0.04))
    $box = [float]($size - ($pad * 2.0))
    $radius = [float]($box * 0.23)
    $endCoord = [float]($pad + $box)

    $tilePath = New-RoundedRectPath $pad $pad $box $box $radius

    # Rich dark midnight-cobalt gradient tile so the colorful Antigravity "A" pops on both light and dark taskbars/titlebars
    $p1 = New-Object System.Drawing.PointF($pad, $pad)
    $p2 = New-Object System.Drawing.PointF($endCoord, $endCoord)
    $c1 = [System.Drawing.Color]::FromArgb(255, 20, 34, 66)
    $c2 = [System.Drawing.Color]::FromArgb(255, 7, 11, 22)
    $bgBrush = New-Object System.Drawing.Drawing2D.LinearGradientBrush($p1, $p2, $c1, $c2)
    $g.FillPath($bgBrush, $tilePath)
    $bgBrush.Dispose()

    # Subtle ambient top-left radial cobalt highlight inside tile
    $g.SetClip($tilePath)
    $glowPath = New-Object System.Drawing.Drawing2D.GraphicsPath
    $glowPath.AddEllipse([float](-$size * 0.15), [float](-$size * 0.25), [float]($size * 1.15), [float]($size * 0.95))
    $glowBrush = New-Object System.Drawing.Drawing2D.PathGradientBrush($glowPath)
    $glowBrush.CenterColor = [System.Drawing.Color]::FromArgb(72, 59, 130, 246)
    $glowBrush.SurroundColors = @([System.Drawing.Color]::FromArgb(0, 59, 130, 246))
    $g.FillPath($glowBrush, $glowPath)
    $glowBrush.Dispose()
    $glowPath.Dispose()

    # Draw tightly-cropped Antigravity logo centered with balanced breathing room
    $logoScale = if ($size -le 24) { 0.74 } else { 0.68 }
    $maxLogoW = $box * $logoScale
    $maxLogoH = $box * $logoScale
    $aspect = [double]$srcCrop.Width / [double]$srcCrop.Height
    if ($aspect -ge 1.0) {
        $drawW = $maxLogoW
        $drawH = $maxLogoW / $aspect
    } else {
        $drawH = $maxLogoH
        $drawW = $maxLogoH * $aspect
    }
    $drawX = $pad + ($box - $drawW) / 2.0
    $drawY = $pad + ($box - $drawH) / 2.0 - ($box * 0.01)

    $destRect = New-Object System.Drawing.RectangleF([float]$drawX, [float]$drawY, [float]$drawW, [float]$drawH)
    $srcRect = New-Object System.Drawing.RectangleF(0, 0, [float]$srcCrop.Width, [float]$srcCrop.Height)
    $g.DrawImage($srcCrop, $destRect, $srcRect, [System.Drawing.GraphicsUnit]::Pixel)

    # Delicate inner specular glass rim stroke (stays clipped cleanly inside tile)
    $strokeW = [float]([math]::Max(1.0, $size * 0.016))
    $rimBrush = New-Object System.Drawing.Drawing2D.LinearGradientBrush(
        (New-Object System.Drawing.PointF($pad, $pad)),
        (New-Object System.Drawing.PointF($pad, $endCoord)),
        [System.Drawing.Color]::FromArgb(110, 191, 219, 254),
        [System.Drawing.Color]::FromArgb(38, 148, 163, 184)
    )
    $rimPen = New-Object System.Drawing.Pen($rimBrush, $strokeW)
    $rimPath = New-RoundedRectPath ($pad + $strokeW * 0.5) ($pad + $strokeW * 0.5) ($box - $strokeW) ($box - $strokeW) ([math]::Max(1.0, $radius - $strokeW * 0.5))
    $g.DrawPath($rimPen, $rimPath)
    $rimPen.Dispose()
    $rimBrush.Dispose()
    $rimPath.Dispose()
    $g.ResetClip()
    $tilePath.Dispose()
    $g.Dispose()

    return $bmp
}

# Load source logo and tightly crop transparent margin
$rawBmp = [System.Drawing.Bitmap]::FromFile($logoPng)
$minX = $rawBmp.Width; $minY = $rawBmp.Height; $maxX = 0; $maxY = 0
for ($y = 0; $y -lt $rawBmp.Height; $y++) {
    for ($x = 0; $x -lt $rawBmp.Width; $x++) {
        if ($rawBmp.GetPixel($x, $y).A -gt 12) {
            if ($x -lt $minX) { $minX = $x }
            if ($y -lt $minY) { $minY = $y }
            if ($x -gt $maxX) { $maxX = $x }
            if ($y -gt $maxY) { $maxY = $y }
        }
    }
}
$cropRect = New-Object System.Drawing.Rectangle($minX, $minY, ($maxX - $minX + 1), ($maxY - $minY + 1))
$cropped = $rawBmp.Clone($cropRect, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
$rawBmp.Dispose()

try {
    $sizes = @(16, 24, 32, 48, 64, 128, 256)
    $frames = New-Object System.Collections.Generic.List[object]

    foreach ($sz in $sizes) {
        $frameBmp = Render-IconFrame $cropped $sz
        $ms = New-Object System.IO.MemoryStream
        $frameBmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
        $bytes = $ms.ToArray()
        $ms.Dispose()
        if ($sz -eq 256) {
            $pngDir = Split-Path -Parent $OutPng
            if ($pngDir -and -not (Test-Path $pngDir)) { New-Item -ItemType Directory -Force -Path $pngDir | Out-Null }
            [System.IO.File]::WriteAllBytes($OutPng, $bytes)
        }
        $frameBmp.Dispose()
        $frames.Add(@{ Size = $sz; Bytes = $bytes })
    }

    $icoDir = Split-Path -Parent $OutIco
    if ($icoDir -and -not (Test-Path $icoDir)) { New-Item -ItemType Directory -Force -Path $icoDir | Out-Null }
    $fs = [System.IO.File]::Create($OutIco)
    $bw = New-Object System.IO.BinaryWriter($fs)
    try {
        # ICONDIR header
        $bw.Write([UInt16]0)                 # reserved
        $bw.Write([UInt16]1)                 # type = 1 (icon)
        $bw.Write([UInt16]$frames.Count)     # count = 7 resolutions

        $offset = [UInt32](6 + 16 * $frames.Count)
        foreach ($f in $frames) {
            $dim = if ($f.Size -ge 256) { [Byte]0 } else { [Byte]$f.Size }
            $bw.Write($dim)                          # width (0 means 256)
            $bw.Write($dim)                          # height (0 means 256)
            $bw.Write([Byte]0)                       # palette colors
            $bw.Write([Byte]0)                       # reserved
            $bw.Write([UInt16]1)                     # color planes
            $bw.Write([UInt16]32)                    # bits per pixel
            $bw.Write([UInt32]$f.Bytes.Length)       # image size
            $bw.Write($offset)                       # data offset
            $offset += [UInt32]$f.Bytes.Length
        }
        foreach ($f in $frames) {
            $bw.Write($f.Bytes)
        }
    } finally {
        $bw.Close()
        $fs.Close()
    }
    Write-Host "[OK] Generated $OutPng (256x256) and multi-res $OutIco ($($sizes -join ',') px)"
} finally {
    $cropped.Dispose()
}
