# Installs the runner on Windows for real, checks that installing again leaves
# one runner, and removes it. For CI only: it writes ~/.airchat, and refuses a
# machine that has one.
$ErrorActionPreference = 'Stop'
Set-Location (Split-Path $PSScriptRoot -Parent)
$dir = Join-Path $env:USERPROFILE '.airchat'
if (Test-Path $dir) { throw 'FAIL: ~/.airchat exists; this is for CI machines only' }

$root = Join-Path $env:USERPROFILE 'runner projects'
New-Item -ItemType Directory $dir, $root | Out-Null
[IO.File]::WriteAllText("$dir\machine.key", ('ab' * 32))
[IO.File]::WriteAllText("$dir\config", "MACHINE_NAME=ci`nAIRCHAT_WEB_URL=http://127.0.0.1:9`nAIRCHAT_RUNNER=on`nAIRCHAT_RUNNER_FROM=nobody`nAIRCHAT_RUNNER_ROOT=$root`n")
$log = "$dir\runner.log"

function Get-Runner { @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -like '*\packages\runner\dist\index.js*' } | ForEach-Object ProcessId) }
function Wait-Start([int]$times) {
    foreach ($i in 1..60) {
        if ((Test-Path $log) -and @(Select-String -Path $log -Pattern 'ci--runner: tasks tagged').Count -ge $times) { return }
        Start-Sleep -Milliseconds 500
    }
    Get-ScheduledTask 'AirChat Runner' | Get-ScheduledTaskInfo | Out-String | Write-Output
    throw "FAIL: the runner did not start ($times)"
}

& scripts\install-runner.ps1
Wait-Start 1
$first = Get-Runner
& scripts\install-runner.ps1
Wait-Start 2
$now = Get-Runner
Get-Content $log
if ($now.Count -ne 1 -or $now[0] -eq $first[0]) { throw "FAIL: after installing again: was $first, now $now" }

& scripts\install-runner.ps1 -Remove
if ((Get-Runner).Count) { throw 'FAIL: still running after -Remove' }
if (Get-ScheduledTask -TaskName 'AirChat Runner' -ErrorAction SilentlyContinue) { throw 'FAIL: the scheduled task is still there' }
Write-Output 'OK: the runner installs, is replaced and can be removed'
exit 0
