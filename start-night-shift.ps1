# start-night-shift.ps1
param(
    [int]$DelayMinutes = 60,
    [int]$MaxRestarts = 4
)

Set-Location C:\Users\VED\night-shift
New-Item -ItemType Directory -Force runs | Out-Null
$wrapperLog = "runs\wrapper-$(Get-Date -Format yyyy-MM-dd).log"

function Log($msg) {
    $line = "[$(Get-Date -Format o)] $msg"
    Add-Content -Path $wrapperLog -Value $line
    Write-Host $line
}

Log "Wrapper started. Waiting $DelayMinutes minutes before the run."
Start-Sleep -Seconds ($DelayMinutes * 60)

# Wait up to 60 more minutes for any open Tirion session to close
$waited = 0
while ((Get-Process -Name tirion -ErrorAction SilentlyContinue) -and $waited -lt 3600) {
    Start-Sleep -Seconds 30
    $waited += 30
}
if (Get-Process -Name tirion -ErrorAction SilentlyContinue) {
    Log "Tirion is still open. Not starting. Close it, then rerun this script."
    exit 1
}

# Refuse to start if secrets or runtime files are tracked
$bad = git ls-files | Where-Object { $_ -match '^(\.env$|state/|runs/|node_modules/)' }
if ($bad) {
    Log "STOP: tracked secret or runtime files: $($bad -join ', ')"
    exit 1
}

# Tests: retry twice for transient failures, then give up
$testsPassed = $false
foreach ($wait in 0, 120, 300) {
    if ($wait -gt 0) { Log "Tests failed. Retrying in $wait seconds."; Start-Sleep -Seconds $wait }
    npm.cmd test
    if ($LASTEXITCODE -eq 0) { $testsPassed = $true; break }
}
if (-not $testsPassed) {
    Log "Tests failed after retries. Run not started."
    exit 1
}

# Keep the laptop awake and set the model
powercfg /change standby-timeout-ac 0
powercfg /change hibernate-timeout-ac 0
$env:TIRION_BUILD_PROVIDER_PROFILE = "google"
$env:TIRION_BUILD_BASE_MODEL = "gemini-3.5-flash-lite"

# Start the agents. If they crash, restart with waits; rate-limit waits happen inside the runner.
$restartWaits = @(120, 300, 900, 1800)
$attempt = 0
while ($true) {
    Log "Starting npm start (attempt $($attempt + 1))."
    npm.cmd start
    $code = $LASTEXITCODE
    if ($code -eq 0) { Log "npm start finished normally."; break }
    if ($attempt -ge $MaxRestarts) { Log "Exit code $code. Restart limit reached. Stopping."; break }
    $w = $restartWaits[[Math]::Min($attempt, $restartWaits.Count - 1)]
    Log "npm start exited with code $code. Restarting in $w seconds. It resumes from saved state."
    Start-Sleep -Seconds $w
    $attempt++
}