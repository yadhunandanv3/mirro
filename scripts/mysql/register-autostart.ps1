<#
.SYNOPSIS  OPTIONAL. Make the dedicated Mirro MySQL start automatically when you sign in to Windows.
           Creates one per-user scheduled task named "Mirro MySQL" (no administrator rights, no Windows service).
           Your data persists across restarts either way; this only saves you from starting the instance by hand.
.PARAMETER Remove  Delete the scheduled task again.
.EXAMPLE   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\mysql\register-autostart.ps1
#>
param([switch]$Remove)
$ErrorActionPreference = 'Stop'
$taskName = 'Mirro MySQL'

if ($Remove) {
    Unregister-ScheduledTask -TaskName $taskName -Confirm:$false -ErrorAction SilentlyContinue
    Write-Host "Scheduled task '$taskName' removed."
    exit 0
}
$start = Join-Path $PSScriptRoot 'start-mirro-mysql.ps1'
$action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$start`""
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable
Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings -Description 'Starts the dedicated Mirro MySQL instance (127.0.0.1:3399) at sign-in.' -Force | Out-Null
Write-Host "Scheduled task '$taskName' created: Mirro MySQL will start when you sign in. Remove it with -Remove."
