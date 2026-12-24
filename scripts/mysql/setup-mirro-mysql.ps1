<#
.SYNOPSIS  ONE-TIME setup of a dedicated, persistent MySQL 8 instance for Mirro.
           * data folder  D:\mirro-mysql-data  (outside the Git repository)
           * listens only on 127.0.0.1:3399, completely separate from any other MySQL on this machine
           * creates database mirro_db (and mirro_test_db for automated tests) and the user mirro_user with rights ONLY on those two
           * generates strong random passwords; they are never printed. The app password goes into D:\mirro\.env,
             the admin (root) password into D:\mirro-mysql-data\root.cnf (readable only by your Windows user)
           * updates ONLY the DB_* lines of .env. Every other setting (JWT_SECRET, INTERNAL_SECRET, ...) is preserved
           Refuses to run if the data folder already contains data.
.EXAMPLE   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\mysql\setup-mirro-mysql.ps1
#>
param([string]$EnvFile = 'D:\mirro\.env')
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'common.ps1')

function New-Secret {
    # 24 random bytes -> 32 letters and digits (safe to place in SQL and .env without quoting)
    $bytes = New-Object byte[] 24
    $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
    $rng.GetBytes($bytes)
    $rng.Dispose()
    ([Convert]::ToBase64String($bytes)).Replace('+', 'A').Replace('/', 'B').TrimEnd('=')
}

function Set-EnvValue([string[]]$Lines, [string]$Key, [string]$Value) {
    $found = $false
    $out = foreach ($line in $Lines) {
        if ($line -match "^$Key=") { $found = $true; "$Key=$Value" } else { $line }
    }
    if (-not $found) { $out += "$Key=$Value" }
    return , @($out)
}

# ---- 1. safety checks ------------------------------------------------------------------------------------------
if (Test-Path (Join-Path $DataDir 'mysql.ibd')) { throw "Data already exists in $DataDir. Setup runs only once. Use start-mirro-mysql.ps1." }
# A folder left over from an interrupted earlier setup (only my.ini and an empty data folder) is fine; anything else is real data.
if (Test-Path $DataRoot) {
    $realFiles = @(Get-ChildItem $DataRoot -Recurse -File -Force | Where-Object { $_.Name -ne 'my.ini' })
    if ($realFiles.Count -gt 0) { throw "$DataRoot already contains files. Refusing to touch it." }
}
if (Test-PortListening $Port) { throw "Port $Port is already in use by another program." }
if (-not (Test-Path "$MysqlBin\mysqld.exe")) { throw "MySQL Server binaries not found in $MysqlBin." }
if (-not (Test-Path $EnvFile)) { throw "$EnvFile not found. Create it from .env.example first." }

if (-not (Test-Path $DataRoot)) { New-Item -ItemType Directory -Path $DataRoot | Out-Null }

# ---- 2. configuration (no secrets in this file) ----------------------------------------------------------------
$ini = @"
[mysqld]
datadir=D:/mirro-mysql-data/data
port=$Port
bind-address=$BindAddr
mysqlx=OFF
log-error=D:/mirro-mysql-data/mysqld-error.log
pid-file=D:/mirro-mysql-data/mysqld.pid
character-set-server=utf8mb4
collation-server=utf8mb4_unicode_ci
default-time-zone=+00:00
max_allowed_packet=64M
max_connections=100
skip-log-bin
# durability: flush the redo log to disk at every commit (the default, stated explicitly because Mirro relies on it)
innodb_flush_log_at_trx_commit=1
sync_binlog=1
"@
Set-Content -Path $ConfigFile -Value $ini -Encoding ascii

# ---- 3. initialise the data directory (root starts with an empty password, local only, until step 5) ---------------
Write-Host 'Initialising data directory...'
# mysqld writes progress to stderr, so run it with Start-Process (PowerShell would treat redirected stderr as an error).
$initLog = Join-Path $DataRoot 'init.log'
$init = Start-Process -FilePath "$MysqlBin\mysqld.exe" -ArgumentList "--defaults-file=`"$ConfigFile`"", '--initialize-insecure', '--console' -Wait -PassThru -NoNewWindow -RedirectStandardError $initLog
if ($init.ExitCode -ne 0 -or -not (Test-Path (Join-Path $DataDir 'mysql.ibd'))) { throw "Initialisation failed (exit $($init.ExitCode)). See $initLog." }

# ---- 4. start ---------------------------------------------------------------------------------------------------
Write-Host 'Starting the instance...'
& (Join-Path $PSScriptRoot 'start-mirro-mysql.ps1')
if ($LASTEXITCODE -ne 0) { throw 'Could not start the new instance.' }

# ---- 5. credentials, database and application user -------------------------------------------------------------
$rootPw = New-Secret
$appPw = New-Secret
$sqlFile = Join-Path $DataRoot 'setup-temp.sql'
try {
    $sql = @"
ALTER USER 'root'@'localhost' IDENTIFIED BY '$rootPw';
CREATE DATABASE IF NOT EXISTS mirro_db CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
CREATE DATABASE IF NOT EXISTS mirro_test_db CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
CREATE USER 'mirro_user'@'localhost' IDENTIFIED BY '$appPw';
CREATE USER 'mirro_user'@'127.0.0.1' IDENTIFIED BY '$appPw';
GRANT ALL PRIVILEGES ON mirro_db.* TO 'mirro_user'@'localhost';
GRANT ALL PRIVILEGES ON mirro_db.* TO 'mirro_user'@'127.0.0.1';
GRANT ALL PRIVILEGES ON mirro_test_db.* TO 'mirro_user'@'localhost';
GRANT ALL PRIVILEGES ON mirro_test_db.* TO 'mirro_user'@'127.0.0.1';
FLUSH PRIVILEGES;
"@
    Set-Content -Path $sqlFile -Value $sql -Encoding ascii
    $ErrorActionPreference = 'Continue'   # a native program's stderr must not abort the script; the exit code is checked instead
    & "$MysqlBin\mysql.exe" --protocol=TCP "--host=$BindAddr" "--port=$Port" --user=root --execute="source $($sqlFile.Replace('\','/'))"
    $sqlExit = $LASTEXITCODE
    $ErrorActionPreference = 'Stop'
    if ($sqlExit -ne 0) { throw 'Creating the database and user failed.' }
} finally {
    if (Test-Path $sqlFile) { Remove-Item $sqlFile -Force }
}

# root credentials for administration (restricted to the current Windows user)
$cnf = "[client]`r`nuser=root`r`npassword=$rootPw`r`nhost=$BindAddr`r`nport=$Port`r`nprotocol=TCP`r`n"
Set-Content -Path $RootCnf -Value $cnf -Encoding ascii
& icacls.exe $RootCnf /inheritance:r /grant:r "$($env:USERNAME):(R,W)" | Out-Null

# ---- 6. point Mirro at the new database (only the DB_* lines change) -------------------------------------------
$backup = "$EnvFile.backup-before-dedicated-mysql"
Copy-Item $EnvFile $backup -Force
$lines = @(Get-Content $EnvFile)
$lines = Set-EnvValue $lines 'DB_HOST' $BindAddr
$lines = Set-EnvValue $lines 'DB_PORT' "$Port"
$lines = Set-EnvValue $lines 'DB_USER' 'mirro_user'
$lines = Set-EnvValue $lines 'DB_PASSWORD' $appPw
$lines = Set-EnvValue $lines 'DB_NAME' 'mirro_db'
# MySQL 8 generated an RSA key pair in the data folder. The public key lets the driver send the password encrypted over plain loopback.
$lines = Set-EnvValue $lines 'DB_SERVER_PUBLIC_KEY_FILE' 'D:/mirro-mysql-data/data/public_key.pem'
Set-Content -Path $EnvFile -Value $lines -Encoding utf8

$rootPw = $null
$appPw = $null
Write-Host ''
Write-Host 'Done.' -ForegroundColor Green
Write-Host "  Instance : $BindAddr`:$Port (local only), data in $DataRoot"
Write-Host '  Database : mirro_db (and mirro_test_db for automated tests), user mirro_user'
Write-Host "  .env     : DB_* updated; previous .env kept as $backup"
Write-Host '  Passwords were generated and stored in .env and root.cnf. They were not displayed.'
