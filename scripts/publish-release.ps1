param(
  [Parameter(Mandatory=$true)]
  [string]$Version,
  [string]$Notes = "Jamptor Connect release",
  [string]$Repo = "MEZTKING/PS5JavaBridge"
)

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

$tag = if ($Version.StartsWith("v")) { $Version } else { "v$Version" }
$gh = "C:\Program Files\GitHub CLI\gh.exe"
if (-not (Test-Path $gh)) { $gh = "gh" }

Write-Host "1. Building optimized Rust + Tauri v2 release binary (JamptorConnect.exe)..." -ForegroundColor Cyan
Set-Location "$root\src-tauri"
cargo build --release
Set-Location $root

$srcExe = "$root\src-tauri\target\release\JamptorConnect.exe"
if (-not (Test-Path $srcExe)) {
  throw "Compiled binary not found at $srcExe"
}

Write-Host "2. Cleaning dist/ so only the single latest .exe exists locally..." -ForegroundColor Cyan
if (Test-Path "$root\dist") { Remove-Item "$root\dist" -Recurse -Force }
New-Item -ItemType Directory -Path "$root\dist" | Out-Null
$outExe = "$root\dist\JamptorConnect.exe"
Copy-Item $srcExe $outExe -Force
$sizeMB = [math]::Round((Get-Item $outExe).Length / 1MB, 2)
Write-Host "   Built $outExe ($sizeMB MB)" -ForegroundColor Green

Write-Host "3. Publishing GitHub release $tag with $outExe..." -ForegroundColor Cyan
& $gh release create $tag $outExe -R $Repo --title "Jamptor Connect $tag" --notes $Notes

Write-Host "4. Pruning all previous GitHub releases & old tags so only $tag remains..." -ForegroundColor Cyan
$releases = (& $gh release list -R $Repo --limit 50 --json tagName | ConvertFrom-Json)
foreach ($rel in $releases) {
  if ($rel.tagName -ne $tag) {
    Write-Host "   Deleting old release: $($rel.tagName)" -ForegroundColor Yellow
    & $gh release delete $rel.tagName -R $Repo --yes --cleanup-tag
  }
}

Write-Host "Done! Only latest release $tag ($sizeMB MB .exe) is kept." -ForegroundColor Green
