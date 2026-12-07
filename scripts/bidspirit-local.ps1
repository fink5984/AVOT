<#
.SYNOPSIS
  A local AVOT for rehearsing the Bidspirit synchronization: the private development database (never the live one),
  files on this disk, a free stand-in for the AI, and the built-in Bidspirit simulator.

.EXAMPLE
  .\scripts\bidspirit-local.ps1              # start AVOT on http://localhost:3200
  .\scripts\bidspirit-local.ps1 -Sample      # create a practice catalog (in a second window)
  .\scripts\bidspirit-local.ps1 -Smoke "--house avot --auction 227"
  .\scripts\bidspirit-local.ps1 -LiveWrites  # start with writing to a real Bidspirit allowed (controlled trial only)
#>
param(
  [switch]$Sample,
  [string]$Smoke,
  [switch]$LiveWrites,
  [int]$Port = 3200
)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$web = Join-Path $root 'apps\web'
$conf = Join-Path $root '.devdb\data\postgresql.conf'
$urlFile = Join-Path $root '.devdb\it-url.txt'
if (-not (Test-Path $conf) -or -not (Test-Path $urlFile)) { throw "אין מסד פיתוח מקומי (.devdb). הריצו קודם scripts\dev-db.ps1" }

& (Join-Path $PSScriptRoot 'dev-db.ps1') -Status | Out-Null
if ($LASTEXITCODE -ne 0) { & (Join-Path $PSScriptRoot 'dev-db.ps1') }

$dbPort = (Select-String -Path $conf -Pattern '^port\s*=\s*(\d+)' | Select-Object -Last 1).Matches[0].Groups[1].Value
$url = (Get-Content $urlFile -Raw).Trim() -replace '@127\.0\.0\.1:\d+/avot_it', "@127.0.0.1:$dbPort/avot_studio"

# the process environment wins over .env.local, which points at the live database
$env:DATABASE_URL = $url
$env:APP_URL = "http://localhost:$Port"
$env:APP_ENV = 'development'
$env:STORAGE_DRIVER = 'local'
$env:NEXT_DIST_DIR = '.next-uidev'
$env:BOOK_AI_OPENAI_BASE_URL = 'http://127.0.0.1:3299/v1'
$env:OPENAI_API_KEY = 'fake'
$env:BOOK_AI_GEMINI_BASE_URL = 'http://127.0.0.1:3299/v1beta'
$env:GEMINI_API_KEY = 'fake'
$env:BIDSPIRIT_LIVE_WRITES = if ($LiveWrites) { 'true' } else { 'false' }

Push-Location $web
try {
  npx prisma migrate deploy
  if ($LASTEXITCODE -ne 0) { throw "עדכון המסד המקומי נכשל" }
  if ($Sample) {
    # dotenv-cli adds only what is not set above (the application secret), it never replaces the local database
    npx.cmd dotenv -e .env.local -- tsx --conditions=react-server scripts/bidspirit-sample.ts
    $code = $LASTEXITCODE
  } elseif ($Smoke) {
    if ($Smoke -match '--write') { $env:BIDSPIRIT_LIVE_WRITES = 'true' }
    $parts = $Smoke -split '\s+' | Where-Object { $_ }
    npx.cmd dotenv -e .env.local -- tsx --conditions=react-server scripts/bidspirit-smoke.ts @parts
    $code = $LASTEXITCODE
  } else {
    $fake = Start-Process node -ArgumentList 'test/e2e-fake-openai.mjs' -PassThru -WindowStyle Hidden
    Write-Host "AVOT מקומית: http://localhost:$Port   (משתמש בדיקה: admin@avot.local)" -ForegroundColor Cyan
    try { npx next dev -p $Port } finally { Stop-Process -Id $fake.Id -ErrorAction SilentlyContinue }
  }
} finally { Pop-Location }
if ($code) { exit $code }
