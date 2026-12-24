<#
.SYNOPSIS  Show whether the dedicated Mirro MySQL instance is running and what it is listening on.
.EXAMPLE   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\mysql\status-mirro-mysql.ps1
#>
. (Join-Path $PSScriptRoot 'common.ps1')

$procs = @(Get-MirroMysqlProcess)
if ($procs.Count -eq 0) {
    Write-Host "Mirro MySQL: NOT running (data folder: $DataRoot, exists: $(Test-Path $DataDir))."
    exit 1
}
Write-Host "Mirro MySQL: running, pid $($procs[0].ProcessId)"
Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue |
    ForEach-Object { Write-Host "  listening on $($_.LocalAddress):$($_.LocalPort)" }
if (Test-Path $RootCnf) {
    $version = & "$MysqlBin\mysql.exe" "--defaults-extra-file=$RootCnf" --batch --skip-column-names -e 'SELECT VERSION()' 2>$null
    $dbs = & "$MysqlBin\mysql.exe" "--defaults-extra-file=$RootCnf" --batch --skip-column-names -e "SELECT GROUP_CONCAT(SCHEMA_NAME) FROM information_schema.SCHEMATA WHERE SCHEMA_NAME LIKE 'mirro%'" 2>$null
    Write-Host "  version: $version"
    Write-Host "  Mirro databases: $dbs"
}
exit 0
