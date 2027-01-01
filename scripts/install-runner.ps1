# Runs the AirChat runner on Windows whenever you are signed in, as the
# scheduled task "AirChat Runner". Set it up in ~/.airchat/config first: see
# "Starting work on a machine" in the README.
#
#   powershell -ExecutionPolicy Bypass -File scripts\install-runner.ps1
#   powershell -ExecutionPolicy Bypass -File scripts\install-runner.ps1 -Remove
param([switch]$Remove)
$ErrorActionPreference = 'Stop'
$task = 'AirChat Runner'

$existing = Get-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue
if ($existing) {
    Stop-ScheduledTask -TaskName $task
    Unregister-ScheduledTask -TaskName $task -Confirm:$false
}
if ($Remove) { Write-Output "Removed the scheduled task `"$task`"."; exit 0 }

$main = Join-Path (Split-Path $PSScriptRoot -Parent) 'packages\runner\dist\index.js'
if (-not (Test-Path $main)) { throw "Not built yet: run `"npm install`" and `"npm run build`" in the AirChat folder first." }
$config = Join-Path $env:USERPROFILE '.airchat\config'
if (-not (Select-String -Path $config -Pattern '^\s*AIRCHAT_RUNNER\s*=\s*on\s*$' -Quiet)) { throw "Set AIRCHAT_RUNNER=on in $config first." }
$node = (Get-Command node).Source
$log = Join-Path $env:USERPROFILE '.airchat\runner.log'

# conhost --headless: no window.
$arguments = "--headless `"$node`" `"$main`" --log `"$log`""
$action = New-ScheduledTaskAction -Execute "$env:SystemRoot\System32\conhost.exe" -Argument $arguments -WorkingDirectory $env:USERPROFILE
$user = "$env:USERDOMAIN\$env:USERNAME"
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable `
    -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew -RestartCount 10 -RestartInterval (New-TimeSpan -Minutes 1)
Register-ScheduledTask -TaskName $task -Action $action -Trigger (New-ScheduledTaskTrigger -AtLogOn -User $user) `
    -Principal (New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited) -Settings $settings | Out-Null
Start-ScheduledTask -TaskName $task
Write-Output "Installed and started `"$task`". Log: $log"
