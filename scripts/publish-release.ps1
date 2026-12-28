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

Write-Host "1. Building Rust + Tauri v2 Windows Installer (JamptorConnect-Setup.exe)..." -ForegroundColor Cyan
npx --yes @tauri-apps/cli@2 build --bundles nsis

$nsisSrc = Get-ChildItem "$root\src-tauri\target\release\bundle\nsis\*-setup.exe" | Sort-Object LastWriteTime -Descending | Select-Object -First 1
if (-not $nsisSrc) { throw "NSIS installer not found under src-tauri\target\release\bundle\nsis\" }

Write-Host "2. Cleaning dist/ so only the single latest installer exists..." -ForegroundColor Cyan
if (Test-Path "$root\dist") { Remove-Item "$root\dist" -Recurse -Force -ErrorAction SilentlyContinue }
New-Item -ItemType Directory -Path "$root\dist" -Force | Out-Null

$setupOut = "$root\dist\JamptorConnect-Setup.exe"
Copy-Item $nsisSrc.FullName $setupOut -Force

$sSize = [math]::Round((Get-Item $setupOut).Length / 1MB, 2)
Write-Host "   Built JamptorConnect-Setup.exe ($sSize MB)" -ForegroundColor Green

Write-Host "3. Publishing GitHub release $tag with JamptorConnect-Setup.exe..." -ForegroundColor Cyan
& $gh release create $tag $setupOut -R $Repo --title "Jamptor Connect $tag" --notes $Notes

Write-Host "4. Pruning all previous GitHub releases & old tags so only $tag remains..." -ForegroundColor Cyan
$releases = (& $gh release list -R $Repo --limit 50 --json tagName | ConvertFrom-Json)
foreach ($rel in $releases) {
  if ($rel.tagName -ne $tag) {
    Write-Host "   Deleting old release: $($rel.tagName)" -ForegroundColor Yellow
    & $gh release delete $rel.tagName -R $Repo --yes --cleanup-tag
  }
}

Write-Host "Done! Only latest release $tag (JamptorConnect-Setup.exe) is kept." -ForegroundColor Green
