# The Nodehouse Operations Runbook

This runbook is the release, Docker, Railway, backup, recovery, and public-smoke contract for The Nodehouse 1.2.1.

## Docker service contract

The committed `compose.yaml` builds the production image, publishes the web listener on host port `8088`, publishes raw Telnet on standard host port `23`, and persists `/app/data` and `/app/files` in directories beside the Compose file. Caddy or another reverse proxy should send the web hostname to port `8088` with WebSocket upgrades intact. Telnet is a separate TCP service and never passes through the HTTP reverse proxy.

Create `.env` from `.env.example`, set `NODE_ENV=production`, and supply a unique `NODEHOUSE_SYSOP_PASSWORD` of at least 12 characters. Then run:

Leave `NODEHOUSE_DB_PATH` unset when upgrading an existing Docker installation so startup can discover and continue using `data/packetbbs.db` or `data/vibebbs.db`. New installations default to `data/nodehouse.db`.

Proxy trust is explicit. Set `NODEHOUSE_TRUSTED_PROXIES` in `.env` to the comma-separated IP address(es) of the reverse proxy that connects to port `8088`, or to `loopback` when Caddy runs on the same host as the container. Nodehouse honors `X-Forwarded-For` only when the immediate socket address is trusted, so an untrusted client cannot spoof its IP to reset the login rate limit. The legacy `TRUST_PROXY=1` setting now means loopback-only compatibility and no longer trusts an arbitrary hop count; do not use it when the proxy is on another host.

```text
# Docker host whose local Caddy proxies to the container:
NODEHOUSE_TRUSTED_PROXIES=loopback

# Separate Caddy edge host forwarding to the Nodehouse host (current VPS):
NODEHOUSE_TRUSTED_PROXIES=10.80.13.11
```

```bash
docker compose up -d --build
docker compose ps
docker compose logs --tail=100 nodehouse
```

Before an upgrade, use SQLite's online backup API or stop the container before copying the database. Preserve both `data/` and `files/`. After an upgrade, require a healthy container and run the public HTTP/Telnet smoke test. At the network edge, forward TCP/80 and TCP/443 to the reverse proxy and TCP/23 directly to the Docker host.

## VPS service contract (current production)

Production runs on a self-hosted VPS host rather than a managed platform. The live board is `https://bbs.packetloss404.com`, terminated by Caddy on the edge host at `10.80.13.11`, which reverse-proxies to the Nodehouse container on `10.80.12.12:8088`; raw Telnet is published directly on TCP `23`.

- Application checkout: `/opt/stacks/packetbbs` (a Git clone of this repository on branch `main`).
- Runtime: the `nodehouse:local` image built by the committed `compose.yaml`; one container named `nodehouse`, one replica.
- Persistent state: `/opt/stacks/packetbbs/data` (SQLite) and `/opt/stacks/packetbbs/files` (file library).
- Secrets: `/opt/stacks/packetbbs/.env` (untracked; never overwritten by a pull).
- Trusted proxy: `/opt/stacks/packetbbs/.env` must contain the exact setting below so the app trusts the Caddy edge's socket address and honours its forwarded client IP:

  ```text
  NODEHOUSE_TRUSTED_PROXIES=10.80.13.11
  ```

  Remove any legacy `TRUST_PROXY=1` from the VPS `.env`; it only trusts loopback and would ignore Caddy's forwarded client address. If Caddy is ever run locally on the same host as Nodehouse instead of on the `10.80.13.11` edge, set `NODEHOUSE_TRUSTED_PROXIES=loopback` instead.

Release procedure (run over SSH on the VPS host):

```bash
cd /opt/stacks/packetbbs
sudo git pull --ff-only
sudo docker compose up -d --build
sudo docker compose ps
sudo docker compose logs --tail=100 nodehouse
```

Then run the public smoke against the live endpoints:

```powershell
$env:NODEHOUSE_SMOKE_WEB_URL = 'https://bbs.packetloss404.com'
$env:NODEHOUSE_SMOKE_TELNET_HOST = '<vps host>'
$env:NODEHOUSE_SMOKE_TELNET_PORT = '23'
npm run smoke
```

`git pull --ff-only` guarantees the deployment matches the reviewed commit; if it refuses, the checkout has drifted and must be inspected rather than force-updated.

## Railway service contract

The committed `railway.json` requires one replica, a `/healthz` deployment health check, and a persistent volume mounted at `/app/data`. Nodehouse reads Railway's `PORT` for HTTP and keeps raw Telnet on a separate `TELNET_PORT` (or Railway's injected `RAILWAY_TCP_APPLICATION_PORT`).

Configure these service variables before deploying a fresh board:

```text
NODE_ENV=production
NODEHOUSE_DB_PATH=/app/data/nodehouse.db
NODEHOUSE_SYSOP_PASSWORD=<long random password, at least 12 characters>
TELNET_PORT=2323
```

Optional variables:

```text
ANTHROPIC_API_KEY=<Door 5 only>
NODEHOUSE_ALLOWED_ORIGINS=https://bbs.example.com
NODEHOUSE_PUBLIC_WEB_URL=https://bbs.example.com
NODEHOUSE_PUBLIC_TELNET_HOST=bbs.example.com
NODEHOUSE_PUBLIC_TELNET_PORT=<Railway TCP proxy port>
NODEHOUSE_TRUSTED_PROXIES=<explicit proxy IP address(es), or loopback>
```

Do not set `PORT` on Railway unless deliberately overriding its provided HTTP port.

In Railway networking:

1. Attach a volume to the Nodehouse service at `/app/data`.
2. Enable HTTP public networking for the web terminal and `/admin`.
3. Add a TCP Proxy whose application port is `2323`.
4. Record the generated TCP proxy domain and external port. The external port is normally not `2323`.
5. Keep the service at one replica; one SQLite database and one BBS node manager are process-local authorities.

Railway configuration references:

- [Public networking and `PORT`](https://docs.railway.com/public-networking)
- [HTTP and TCP Proxy on one service](https://docs.railway.com/networking/tcp-proxy)
- [Persistent volumes](https://docs.railway.com/volumes)
- [Volume backups](https://docs.railway.com/volumes/backups)
- [Deployment health checks](https://docs.railway.com/deployments/healthchecks)

## Release gate

Run from a clean checkout:

```bash
npm ci
npm run verify
npm run smoke
npm run test:browser
npm audit --omit=dev --audit-level=high
```

`npm run verify` checks every source file for syntax, runs the unit suite, and runs the end-to-end suite (`test/e2e/**/*.test.js`), which boots the real server on ephemeral ports and drives the Telnet and WebSocket transports.

`npm run test:browser` runs the Playwright suite (`test/browser/**/*.spec.js`) against a real headless Chromium: the xterm.js web terminal, the login flow, and the SysOp control desk. Install the browser once with `npx playwright install chromium` (CI uses `--with-deps`).

`npm run smoke` starts The Nodehouse against an isolated temporary SQLite database, checks `/healthz`, loads the web terminal, opens the Telnet listener, and shuts the process down.

For a deployed board, provide the public endpoints instead of starting a local process:

```powershell
$env:NODEHOUSE_SMOKE_WEB_URL = 'https://bbs.example.com'
$env:NODEHOUSE_SMOKE_TELNET_HOST = 'bbs.example.com'
$env:NODEHOUSE_SMOKE_TELNET_PORT = '15140'
npm run smoke
```

The public smoke uses no caller credentials and only reads the health response, web-terminal shell, and Telnet welcome banner.

## Health and monitoring

`GET /healthz` returns `200` only when the process can query SQLite. The response includes the Nodehouse version, process uptime, database status, and online-node count. It contains no credentials or filesystem paths.

Railway uses this endpoint while activating a deployment. It is not continuous monitoring; use a separate uptime monitor if ongoing alerting is required.

## Backups and recovery

Enable daily and weekly backups for the `/app/data` Railway volume. Take a manual backup before schema changes or a release rollback.

For a local stopped service, preserve the entire `data/` directory so the SQLite database and any WAL sidecars remain together. Do not copy only the main `.db` file while Nodehouse is running.

Recovery procedure:

1. Stop or isolate the current service.
2. Restore the selected Railway volume backup to `/app/data`.
3. Confirm `NODEHOUSE_DB_PATH=/app/data/nodehouse.db`.
4. Deploy the known-good Nodehouse tag or commit.
5. Check `/healthz`, then run the public HTTP/Telnet smoke command.
6. Sign in as SysOp and verify callers, messages, mail, and the recent call log.

## Credential and exposure checklist

- A fresh production database will not start without `NODEHOUSE_SYSOP_PASSWORD` of at least 12 characters.
- The `SysOp / sysop` seed exists only in explicit development/test mode.
- Existing databases are not silently re-keyed. Reset any historical default SysOp password before public exposure.
- New caller and admin-reset passwords require at least eight characters.
- Telnet is plaintext by design. Do not reuse a Nodehouse password on any other service.
- Browser WebSockets accept same-origin requests plus explicit `NODEHOUSE_ALLOWED_ORIGINS` entries.
- Reverse proxy trust is explicit via `NODEHOUSE_TRUSTED_PROXIES` (proxy IPs or `loopback`); `X-Forwarded-For` from any other socket is ignored, so login rate limits cannot be reset by spoofing headers.
- Login, registration, connection, request-size, and terminal-input limits are process-local safeguards, and the Telnet and WebSocket listeners each carry their own budget rather than sharing one. Put an internet-facing reverse proxy or platform protection in front of HTTP for broader abuse control.

## Rollback

Code rollback and data rollback are separate decisions:

- Re-deploy a prior Git tag when code is bad but the database is healthy and schema-compatible.
- Restore a volume backup only when data is damaged or a migration cannot be reversed.
- After either path, run the public smoke and inspect the SysOp dashboard before reopening normal access.
