# Dedicated local MySQL (optional Windows helper)

On Windows, `scripts/mysql/` can run a Mirro-only MySQL 8 instance that is completely separate from any other MySQL service on your computer. The folder and port below are the defaults of those scripts (change them in `scripts/mysql/common.ps1`); on other systems just use any MySQL 8 and set `DB_*` in `.env`.

| | |
|---|---|
| Data folder | set by `DataDir` in `scripts/mysql/common.ps1`; outside the Git repository, survives restarts |
| Address | `127.0.0.1:3399` (local only, never reachable from the network) |
| Databases | `mirro_db` (the app) and `mirro_test_db` (automated tests) |
| App user | `mirro_user`, with rights only on those two databases. Its password is in the `.env` file in the project root (`DB_PASSWORD`) |
| Admin user | `root`, password in `root.cnf` in the data folder (readable only by your Windows user) |

One-time setup (it refuses to run again if data exists):

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\mysql\setup-mirro-mysql.ps1
```

Daily use:

| Command | What it does |
|---|---|
| `npm run mysql:start` | Start the instance (safe to repeat) |
| `npm run mysql:stop` | Clean shutdown. Only ever stops the instance whose data folder is the configured one (`DataDir` in `scripts/mysql/common.ps1`) |
| `npm run mysql:status` | Is it running, on which address, which databases |
| `powershell -NoProfile -ExecutionPolicy Bypass -File scripts\mysql\register-autostart.ps1` | Optional: start it automatically when you sign in to Windows (`-Remove` undoes it) |

Your data is stored on disk, so it is still there after a restart of the computer. The instance itself does not start by itself after a reboot unless you register the optional auto-start, so run `npm run mysql:start` before `npm run dev`.

## Connect with MySQL Workbench

1. Open Workbench and click the **+** next to "MySQL Connections".
2. Connection Name: `Mirro (local)`. Method: **Standard (TCP/IP)**.
3. Hostname `127.0.0.1`, Port `3399`, Username `mirro_user`.
4. Click **Store in Vault...** and paste the value of `DB_PASSWORD` from the `.env` file in the project root (open the file in Notepad on your own machine and copy only that value).
5. Default Schema: `mirro_db`. Click **Test Connection**, then **OK**.
6. Use `127.0.0.1`, not `localhost`, and port `3399`. If Workbench shows an authentication error, open **Advanced** and tick "Use SSL: If available" (or leave it default) and try again.

For administration (creating users, etc.) you can create a second connection with Username `root` and the password from `root.cnf` in the data folder.

The app itself needs one extra setting for this instance: `DB_SERVER_PUBLIC_KEY_FILE` in `.env` (already set). MySQL 8's default password method needs the server's public key when TLS is off, and the driver will not fetch it over the wire for safety.
