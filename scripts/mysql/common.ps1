# Shared settings for the dedicated Mirro MySQL instance. Dot-sourced by the other scripts in this folder.
# This instance is completely separate from any other MySQL service on the machine (it only ever touches the process whose command line contains its own data folder).

$script:MysqlBin   = 'C:\Program Files\MySQL\MySQL Server 8.0\bin'
$script:DataRoot   = 'D:\mirro-mysql-data'          # outside the Git repository
$script:DataDir    = Join-Path $script:DataRoot 'data'
$script:ConfigFile = Join-Path $script:DataRoot 'my.ini'
$script:RootCnf    = Join-Path $script:DataRoot 'root.cnf'   # root credentials for admin use, readable only by your Windows user
$script:ErrorLog   = Join-Path $script:DataRoot 'mysqld-error.log'
$script:Port       = 3399
$script:BindAddr   = '127.0.0.1'

function Get-MirroMysqlProcess {
    # Only a mysqld.exe started with THIS instance's folder on its command line counts. Any other MySQL
    # (including processes whose command line cannot be read) is never matched, so it can never be stopped by mistake.
    Get-CimInstance Win32_Process -Filter "Name='mysqld.exe'" -ErrorAction SilentlyContinue |
        Where-Object { $_.CommandLine -and $_.CommandLine -like "*$($script:DataRoot)*" }
}

function Test-PortListening([int]$p) {
    [bool](Get-NetTCPConnection -LocalPort $p -State Listen -ErrorAction SilentlyContinue)
}

function Test-MirroMysqlReady {
    if (-not (Test-Path $script:RootCnf)) { return (Test-PortListening $script:Port) }
    $ErrorActionPreference = 'Continue'   # function scope only: a failed ping prints to stderr and must not abort the caller
    & "$($script:MysqlBin)\mysqladmin.exe" "--defaults-extra-file=$($script:RootCnf)" ping --silent 2>$null | Out-Null
    return ($LASTEXITCODE -eq 0)
}
