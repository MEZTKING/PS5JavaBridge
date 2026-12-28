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

Write-Host "1. Building Rust + Tauri v2 Portable .exe AND Windows NSIS Installer..." -ForegroundColor Cyan
npx --yes @tauri-apps/cli@2 build --bundles nsis

$portableSrc = "$root\src-tauri\target\release\JamptorConnect.exe"
$nsisSrc = Get-ChildItem "$root\src-tauri\target\release\bundle\nsis\*-setup.exe" | Sort-Object LastWriteTime -Descending | Select-Object -First 1

if (-not (Test-Path $portableSrc)) { throw "Portable binary not found at $portableSrc" }
if (-not $nsisSrc) { throw "NSIS installer not found under src-tauri\target\release\bundle\nsis\" }

Write-Host "2. Cleaning dist/ so only the latest Portable + Setup installers exist..." -ForegroundColor Cyan
if (Test-Path "$root\dist") { Remove-Item "$root\dist" -Recurse -Force }
New-Item -ItemType Directory -Path "$root\dist" | Out-Null

$portableOut = "$root\dist\JamptorConnect-Portable.exe"
$setupOut = "$root\dist\JamptorConnect-Setup.exe"
Copy-Item $portableSrc $portableOut -Force
Copy-Item $nsisSrc.FullName $setupOut -Force

$pSize = [math]::Round((Get-Item $portableOut).Length / 1MB, 2)
$sSize = [math]::Round((Get-Item $setupOut).Length / 1MB, 2)
Write-Host "   Built JamptorConnect-Setup.exe ($sSize MB) & JamptorConnect-Portable.exe ($pSize MB)" -ForegroundColor Green

Write-Host "3. Publishing GitHub release $tag with both options..." -ForegroundColor Cyan
& $gh release create $tag $setupOut $portableOut -R $Repo --title "Jamptor Connect $tag" --notes $Notes

Write-Host "4. Pruning all previous GitHub releases & old tags so only $tag remains..." -ForegroundColor Cyan
$releases = (& $gh release list -R $Repo --limit 50 --json tagName | ConvertFrom-Json)
foreach ($rel in $releases) {
  if ($rel.tagName -ne $tag) {
    Write-Host "   Deleting old release: $($rel.tagName)" -ForegroundColor Yellow
    & $gh release delete $rel.tagName -R $Repo --yes --cleanup-tag
  }
}

Write-Host "Done! Only latest release $tag (Setup + Portable) is kept." -ForegroundColor Green
