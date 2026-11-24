<#
  Builds everything into .\dist :
    pry-setup.exe        the double-click Windows installer (contains pry.exe + the deployment kit)
    pry.exe              the engine on its own (Windows)
    pry-linux-amd64 ...  engines for servers / other systems
  Usage:  powershell -ExecutionPolicy Bypass -File scripts\build.ps1 [-SkipTests]
#>
param([switch]$SkipTests)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root
$dist = Join-Path $root 'dist'
New-Item -ItemType Directory -Force $dist | Out-Null
$ver = (Select-String -Path 'cmd\pry\main.go' -Pattern 'var version = "([^"]+)"').Matches[0].Groups[1].Value

function Step($t) { Write-Host "`n== $t" -ForegroundColor Magenta }
function GoBuild($os, $arch, $out, $pkg, $extra = '') {
  $env:GOOS = $os; $env:GOARCH = $arch; $env:CGO_ENABLED = '0'
  try { go build -trimpath -ldflags "-s -w $extra" -o $out $pkg; if ($LASTEXITCODE) { throw "go build failed for $out" } }
  finally { Remove-Item Env:GOOS, Env:GOARCH, Env:CGO_ENABLED -ErrorAction SilentlyContinue }
}

Step 'Web app (CodeMirror editor, UI) -> internal/hub/web'
Push-Location web-src
if (-not (Test-Path node_modules)) { npm ci }
node build.mjs
if ($LASTEXITCODE) { throw 'web build failed' }
Pop-Location

if (-not $SkipTests) {
  Step 'Tests'
  $env:GOARCH = 'amd64'; go test ./internal/... ; $c = $LASTEXITCODE; Remove-Item Env:GOARCH
  if ($c) { throw 'tests failed' }
}

Step 'Engines'
GoBuild windows amd64 "$dist\pry.exe" './cmd/pry'
GoBuild linux amd64 "$dist\pry-linux-amd64" './cmd/pry'
GoBuild linux arm64 "$dist\pry-linux-arm64" './cmd/pry'
GoBuild darwin arm64 "$dist\pry-darwin-arm64" './cmd/pry'
GoBuild darwin amd64 "$dist\pry-darwin-amd64" './cmd/pry'

Step 'Installer payload'
$pl = 'cmd\pry-setup\payload'
Remove-Item -Recurse -Force $pl -ErrorAction SilentlyContinue
New-Item -ItemType Directory -Force "$pl\deployment" | Out-Null
Copy-Item "$dist\pry.exe" $pl
Copy-Item "$dist\pry-linux-amd64" $pl
Get-ChildItem deployment -Force | Where-Object { $_.Name -notin 'pry-linux-amd64', '.env' } | Copy-Item -Destination "$pl\deployment" -Recurse -Force
Copy-Item fly.toml, railway.json, docker-compose.yml "$pl\deployment" -Force   # host configs live in the repo root; the kit gets a copy
# also ship a ready-to-use deployment folder next to the installer
$kit = "$dist\deployment"
Remove-Item -Recurse -Force $kit -ErrorAction SilentlyContinue
Copy-Item "$pl\deployment" $kit -Recurse
Copy-Item "$dist\pry-linux-amd64" $kit

Step 'Installer (pry-setup.exe)'
GoBuild windows amd64 "$dist\pry-setup.exe" './cmd/pry-setup' '-H windowsgui'

Remove-Item "$dist\*~" -Force -ErrorAction SilentlyContinue
Get-ChildItem $dist -File | ForEach-Object { '{0,-22} {1,8:N1} MB' -f $_.Name, ($_.Length / 1MB) }
Write-Host "`nDone. Double-click dist\pry-setup.exe" -ForegroundColor Green
Write-Host "To update an installed pry from this build (once): pry config update-source `"$dist`"   then: pry --update" -ForegroundColor DarkGray

