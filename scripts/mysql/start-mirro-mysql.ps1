<#
.SYNOPSIS  Start the dedicated Mirro MySQL instance (127.0.0.1:3399). Safe to run repeatedly.
.EXAMPLE   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\mysql\start-mirro-mysql.ps1
#>
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'common.ps1')

$running = @(Get-MirroMysqlProcess)
if ($running.Count -gt 0) {
    Write-Host "Mirro MySQL is already running (pid $($running[0].ProcessId)) on $($BindAddr):$Port."
    exit 0
}
if (-not (Test-Path (Join-Path $DataDir 'mysql.ibd'))) {
    Write-Host "No Mirro MySQL data found in $DataDir. Run scripts\mysql\setup-mirro-mysql.ps1 first." -ForegroundColor Red
    exit 1
}
if (Test-PortListening $Port) {
    Write-Host "Port $Port is already used by another program. Nothing was started. Stop that program or change the port in $ConfigFile." -ForegroundColor Red
    exit 1
}

$proc = Start-Process -FilePath "$MysqlBin\mysqld.exe" -ArgumentList "--defaults-file=`"$ConfigFile`"" -WindowStyle Hidden -PassThru
for ($i = 0; $i -lt 90; $i++) {
    Start-Sleep -Milliseconds 700
    if ($proc.HasExited) {
        Write-Host "mysqld exited during startup. See $ErrorLog for the reason." -ForegroundColor Red
        exit 1
    }
    if ((Test-PortListening $Port) -and (Test-MirroMysqlReady)) {
        Write-Host "Mirro MySQL is running (pid $($proc.Id)) on $($BindAddr):$Port. Data: $DataDir"
        exit 0
    }
}
Write-Host "Mirro MySQL did not become ready within 60 seconds. See $ErrorLog." -ForegroundColor Red
exit 1
