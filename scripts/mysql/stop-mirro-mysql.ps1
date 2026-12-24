<#
.SYNOPSIS  Stop the dedicated Mirro MySQL instance cleanly (it flushes everything to disk first).
           Only the instance whose data folder is D:\mirro-mysql-data is ever touched. Other MySQL services are never stopped.
.PARAMETER Force  If a clean shutdown has not finished after 60 seconds, end the process anyway (last resort).
.EXAMPLE   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\mysql\stop-mirro-mysql.ps1
#>
param([switch]$Force)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'common.ps1')

$procs = @(Get-MirroMysqlProcess)
if ($procs.Count -eq 0) {
    Write-Host 'Mirro MySQL is not running.'
    exit 0
}
$id = $procs[0].ProcessId
Write-Host "Shutting down Mirro MySQL (pid $id) cleanly..."
if (Test-Path $RootCnf) {
    $ErrorActionPreference = 'Continue'   # native stderr must not abort the script; we wait for the process to exit below
    & "$MysqlBin\mysqladmin.exe" "--defaults-extra-file=$RootCnf" shutdown 2>$null | Out-Null
    $ErrorActionPreference = 'Stop'
} else {
    Write-Host "root.cnf not found, cannot request a clean shutdown." -ForegroundColor Yellow
}
for ($i = 0; $i -lt 85; $i++) {
    Start-Sleep -Milliseconds 700
    if (-not (Get-Process -Id $id -ErrorAction SilentlyContinue)) {
        Write-Host 'Mirro MySQL stopped. Your data is safe in D:\mirro-mysql-data.'
        exit 0
    }
}
if ($Force) {
    Stop-Process -Id $id -Force
    Write-Host 'Forced stop. MySQL will run crash recovery at the next start (InnoDB is crash-safe).' -ForegroundColor Yellow
    exit 0
}
Write-Host "Still shutting down after 60 seconds. Wait a little, or run again with -Force as a last resort." -ForegroundColor Yellow
exit 1
