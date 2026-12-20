param(
  [string]$Source = (Join-Path $PSScriptRoot '..\new_ico.jpeg'),
  [string[]]$TargetDirs = @(
    (Join-Path $PSScriptRoot '..\src\desktop\assets'),
    (Join-Path $PSScriptRoot '..\src\core\ui\assets')
  )
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing

$sourcePath = [System.IO.Path]::GetFullPath($Source)
if (-not (Test-Path -LiteralPath $sourcePath -PathType Leaf)) {
  throw "Icon source not found: $sourcePath"
}
$src = [System.Drawing.Image]::FromFile($sourcePath)
try {
  $srcW = $src.Width
  $srcH = $src.Height
  if ($srcW -le 0 -or $srcH -le 0) { throw "Icon source has invalid dimensions: ${srcW}x${srcH}" }
  $side = [Math]::Min($srcW, $srcH)
  $cropX = [int][Math]::Floor(($srcW - $side) / 2)
  $cropY = [int][Math]::Floor(($srcH - $side) / 2)
  $cropRect = New-Object System.Drawing.Rectangle($cropX, $cropY, $side, $side)
  Write-Output "Source: $sourcePath (${srcW}x${srcH}) center-crop=${side}x${side}"

  function Get-SquarePngBytes([int]$size) {
    $bmp = New-Object System.Drawing.Bitmap($size, $size, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    try {
      $g.CompositingMode = [System.Drawing.Drawing2D.CompositingMode]::SourceCopy
      $g.CompositingQuality = [System.Drawing.Drawing2D.CompositingQuality]::HighQuality
      $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
      $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
      $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality
      $dest = New-Object System.Drawing.Rectangle(0, 0, $size, $size)
      $g.DrawImage($src, $dest, $cropRect, [System.Drawing.GraphicsUnit]::Pixel)
      $ms = New-Object System.IO.MemoryStream
      try {
        $bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
        return ,$ms.ToArray()
      } finally { $ms.Dispose() }
    } finally {
      $g.Dispose()
      $bmp.Dispose()
    }
  }

  $icoSizes = @(16, 24, 32, 48, 64, 128, 256)
  $icoImages = @()
  foreach ($size in $icoSizes) { $icoImages += ,(Get-SquarePngBytes $size) }

  $ms = New-Object System.IO.MemoryStream
  $bw = New-Object System.IO.BinaryWriter($ms)
  try {
    $bw.Write([UInt16]0)              # reserved
    $bw.Write([UInt16]1)              # type: icon
    $bw.Write([UInt16]$icoSizes.Count)
    $offset = 6 + (16 * $icoSizes.Count)
    for ($i = 0; $i -lt $icoSizes.Count; $i++) {
      $size = $icoSizes[$i]
      $bytes = $icoImages[$i]
      $dim = if ($size -ge 256) { [byte]0 } else { [byte]$size }
      $bw.Write($dim)                 # width
      $bw.Write($dim)                 # height
      $bw.Write([byte]0)              # palette
      $bw.Write([byte]0)              # reserved
      $bw.Write([UInt16]1)            # planes
      $bw.Write([UInt16]32)           # bit count
      $bw.Write([UInt32]$bytes.Length)
      $bw.Write([UInt32]$offset)
      $offset += $bytes.Length
    }
    for ($i = 0; $i -lt $icoImages.Count; $i++) { $bw.Write($icoImages[$i]) }
    $bw.Flush()
    $icoBytes = $ms.ToArray()
  } finally {
    $bw.Dispose()
    $ms.Dispose()
  }

  $pngs = [ordered]@{
    'icon.png' = 512
    'icon-256.png' = 256
    'icon-64.png' = 64
    'icon-32.png' = 32
  }
  $pngBytes = @{}
  foreach ($name in $pngs.Keys) { $pngBytes[$name] = Get-SquarePngBytes $pngs[$name] }

  foreach ($dir in $TargetDirs) {
    $resolved = [System.IO.Path]::GetFullPath($dir)
    [System.IO.Directory]::CreateDirectory($resolved) | Out-Null
    [System.IO.File]::WriteAllBytes((Join-Path $resolved 'icon.ico'), $icoBytes)
    foreach ($name in $pngs.Keys) {
      [System.IO.File]::WriteAllBytes((Join-Path $resolved $name), $pngBytes[$name])
    }
    Write-Output "Wrote icons to $resolved"
  }
} finally {
  $src.Dispose()
}
