# AegisPanel API

AegisPanel ships with a public, token-authenticated HTTP API for automation and
integration. It is separate from the (internal) endpoints the web UI uses.

- **Base URL**: `http://<panel-host>:3000`
- **Versioning**: public endpoints live under `/api/v1/*`
- **Auth**: `Authorization: Bearer aep_...`

The same reference is available inside the panel for admins at **Admin → API Docs**
(`/admin/api-docs`), with copyable examples.

---

## 1. API tokens

API tokens are **admin-scoped** long-lived credentials created by an admin from
the panel. They carry the same privileges as the creating admin's browser
session and work on **all** `/api/*` routes.

### Create a token (admin, browser session)

Tokens cannot be created with a token — this endpoint requires a web session.

```bash
# 1. Log in in your browser first, or reuse a session cookie:
#    curl -c cookies.txt -X POST .../auth/login -d "username=admin&password=..."
# 2. Create the token:
curl -b cookies.txt -X POST http://localhost:3000/api/admin/api-tokens \
     -H 'Content-Type: application/json' \
     -d '{"name":"ci-deploy-bot"}'
```

Response (plaintext token shown **once**):

```json
{
  "id": 1,
  "name": "ci-deploy-bot",
  "prefix": "aep_1a2b3c4d",
  "created_by": 1,
  "created_at": "2026-12-31 06:30:00",
  "last_used_at": null,
  "revoked_at": null,
  "token": "aep_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx",
  "warning": "Copy this token now. Only its SHA-256 hash is stored; it cannot be retrieved later."
}
```

### List tokens (admin, browser session)

```bash
curl -b cookies.txt http://localhost:3000/api/admin/api-tokens
```

Returns each token's `id`, `name`, `prefix`, `created_at`, `last_used_at`,
`revoked_at`, and the creating user — never the hash or plaintext.

### Revoke a token (admin, browser session)

```bash
curl -b cookies.txt -X DELETE http://localhost:3000/api/admin/api-tokens/1
```

Revoking is irreversible; the row is kept for audit purposes. Revoked tokens
immediately fail authentication (`401`).

### Using a token

```bash
TOKEN='aep_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx'
curl -H "Authorization: Bearer $TOKEN" http://localhost:3000/api/v1
```

Notes:

- Tokens work on `/api/*` only — never on the web UI routes.
- Token management routes (`/api/admin/api-tokens*`) reject tokens: you cannot
  mint or revoke tokens with a token.
- Token usage (`last_used_at`) is recorded for audit.
- Tokens created by a now-suspended or deleted admin stop working immediately.

---

## 2. Identity check

```bash
curl -H "Authorization: Bearer $TOKEN" http://localhost:3000/api/v1
```

```json
{
  "api": "AegisPanel API",
  "version": "v1",
  "authenticated_as": "admin",
  "token": { "id": 1, "name": "ci-deploy-bot", "prefix": "aep_1a2b3c4d" }
}
```

---

## 3. Servers

### List servers

```bash
curl -H "Authorization: Bearer $TOKEN" http://localhost:3000/api/v1/servers
```

```json
{
  "servers": [
    {
      "id": 2,
      "name": "Survival SMP",
      "description": "",
      "owner_id": 1,
      "limits": { "ram_mb": 4096, "cpu": 2, "disk_mb": 10240 },
      "port": 25565,
      "status": "running",
      "server_ip": "",
      "ip_alias": null,
      "port_alias": null,
      "additional_ports": [],
      "allocation_limit": 5,
      "version": "latest",
      "server_type": "paper",
      "node_id": 1,
      "node_name": "Node 1",
      "created_at": "2026-12-31 06:00:00",
      "lease": {
        "expires_at": "2027-01-30T00:00:00.000Z",
        "suspended": false,
        "expired": false,
        "user_renewed_at": null
      }
    }
  ]
}
```

`lease.expires_at` is `null` for lifetime servers. `lease.suspended` is `true`
when the server was auto-suspended for an expired lease; `lease.expired`
also reflects a lease whose date has passed but which the watchdog has not
yet re-checked. `user_renewed_at` records the owner's one-time self-renewal.

### Server details

```bash
curl -H "Authorization: Bearer $TOKEN" http://localhost:3000/api/v1/servers/2
```

### Power a server

`action`: `start` | `stop` | `restart` | `kill`

```bash
curl -H "Authorization: Bearer $TOKEN" -X POST \
     http://localhost:3000/api/v1/servers/2/power \
     -H 'Content-Type: application/json' \
     -d '{"action":"restart"}'
```

```json
{ "success": true, "action": "restart", "message": "Server restarted" }
```

### Renew a server (extend lease)

Extends the lease by `days` (1–36500) from `max(now, current expiry)`, or
clears the expiry for a lifetime server. Same rules as the admin panel:
admin unrestricted; a lifetime server cannot be extended (`400`); clearing
`expiry_suspended` revives a suspended server.

```bash
curl -H "Authorization: Bearer $TOKEN" -X POST \
     http://localhost:3000/api/v1/servers/2/renew \
     -H 'Content-Type: application/json' \
     -d '{"days":30}'
```

```json
{ "success": true, "expires_at": "2027-02-28T00:00:00.000Z", "message": "Extended by 30 day(s) — now expires 2/28/2027, 12:00:00 AM." }
```

Lifetime (clear the expiry):

```bash
curl -H "Authorization: Bearer $TOKEN" -X POST \
     http://localhost:3000/api/v1/servers/2/renew \
     -H 'Content-Type: application/json' \
     -d '{"lifetime":true}'
```

```json
{ "success": true, "lifetime": true, "message": "Expiry cleared — the server is now lifetime." }
```

### Set (or clear) a server's expiry

Explicit lease control: `expires_at` as an ISO-8601 date, or `null` for lifetime.

```bash
# Set an expiry date
curl -H "Authorization: Bearer $TOKEN" -X PUT \
     http://localhost:3000/api/v1/servers/2/expiry \
     -H 'Content-Type: application/json' \
     -d '{"expires_at":"2027-03-01T00:00:00.000Z"}'

# Clear the expiry (lifetime)
curl -H "Authorization: Bearer $TOKEN" -X PUT \
     http://localhost:3000/api/v1/servers/2/expiry \
     -H 'Content-Type: application/json' \
     -d '{"expires_at":null}'
```

- Setting a **past** date suspends the server immediately (same full-lockout
  and force-stop path as the lease watchdog — 30s tick not required).
- Setting a **future** date on a suspended server revives it.
- `400` if `expires_at` is missing or not a valid date.

### Renewal settings (read/update)

```bash
# Read the panel-wide renewal policy
curl -H "Authorization: Bearer $TOKEN" http://localhost:3000/api/v1/settings/renewal
```

```json
{ "userRenewalEnabled": true, "userRenewalDays": 30, "defaultLeaseDays": 0 }
```

```bash
# Partial update; unset fields keep their current values
curl -H "Authorization: Bearer $TOKEN" -X PATCH \
     http://localhost:3000/api/v1/settings/renewal \
     -H 'Content-Type: application/json' \
     -d '{"userRenewalDays":14}'
```

Validation: `userRenewalDays` integer 1–3650 · `defaultLeaseDays` integer
0–36500 (0 = lifetime default) · `userRenewalEnabled` boolean. Changes are
persisted to the panel settings store immediately and are atomic per request.

### Console logs (internal UI endpoint, also token-compatible)

The web UI's internal console endpoints accept Bearer tokens (they are
`/api/*` routes), e.g. fetch console history:

```bash
curl -H "Authorization: Bearer $TOKEN" \
     "http://localhost:3000/api/servers/2/console-logs?lines=50"
```

Note: routes outside `/api/*` (such as the browser console page and the
`/servers/:id/...` form posts) are **not** reachable with API tokens — this
is intentional so tokens can never drive the web UI.

---

## 4. Nodes (Wings daemons)

Node `token` / `token_hash` are never returned.

### List nodes

```bash
curl -H "Authorization: Bearer $TOKEN" http://localhost:3000/api/v1/nodes
```

```json
{
  "nodes": [
    {
      "id": 1,
      "name": "Node 1",
      "ip_address": "203.0.113.10",
      "daemon_port": 8787,
      "port_ranges": [{ "start": 25565, "end": 25665 }],
      "ram_mb": 8192,
      "cpu_cores": 4,
      "disk_mb": 102400,
      "status": "online",
      "server_count": 3,
      "last_heartbeat": "2026-12-31 06:14:32"
    }
  ]
}
```

### Node details (incl. port allocations and servers)

```bash
curl -H "Authorization: Bearer $TOKEN" http://localhost:3000/api/v1/nodes/1
```

### Create / update a node

The existing admin routes work with tokens (same admin privileges):

```bash
# Create — the plaintext Wings token is shown ONCE in the response
curl -H "Authorization: Bearer $TOKEN" -X POST \
     http://localhost:3000/api/nodes \
     -H 'Content-Type: application/json' \
     -d '{"name":"Node 2","ipAddress":"203.0.113.20","daemonPort":8787,
          "ramMb":16384,"diskMb":204800,"cpuCores":8,
          "portRanges":[{"start":25565,"end":25665}]}'
```

```bash
# Update
curl -H "Authorization: Bearer $TOKEN" -X PATCH \
     http://localhost:3000/api/nodes/2 \
     -H 'Content-Type: application/json' \
     -d '{"ramMb":32768}'
```

---

## 5. Users

Password hashes are never returned.

### List users

```bash
curl -H "Authorization: Bearer $TOKEN" http://localhost:3000/api/v1/users
```

### User details

```bash
curl -H "Authorization: Bearer $TOKEN" http://localhost:3000/api/v1/users/7
```

### Create a user (bcrypt-hashed password)

```bash
curl -H "Authorization: Bearer $TOKEN" -X POST \
     http://localhost:3000/api/v1/users \
     -H 'Content-Type: application/json' \
     -d '{"username":"alice","email":"alice@example.com","password":"s3cure-passw0rd","role":"user"}'
```

- `username`: 3–40 chars, `A–Z a–z 0–9 _ . -`
- `password`: minimum 8 characters
- `role`: `user` (default) or `admin`
- `status`: `active` (default) or `suspended`

### Update a user's role/status

```bash
curl -H "Authorization: Bearer $TOKEN" -X PATCH \
     http://localhost:3000/api/v1/users/7 \
     -H 'Content-Type: application/json' \
     -d '{"role":"admin"}'
```

At least one of `role` / `status` is required. Demoting the **last active
admin** is rejected with `400`.

---

## 6. Error format

Errors are JSON with a message:

```json
{ "error": "Server not found" }
```

Status codes: `400` invalid input · `401` missing/invalid/revoked token ·
`403` insufficient privileges · `404` not found · `409` conflict
(duplicate username/email) · `500` server error.

---

## 7. Security notes

- Store tokens like passwords. Treat them as root-equivalent for the panel.
- Tokens are SHA-256-hashed at rest; the plaintext is shown once at creation.
- Create one token per integration so you can revoke selectively.
- Revoking a token takes effect immediately (checked per request).
- `last_used_at` is updated on every authenticated request for auditing.

---

## 8. In-panel updater ("Update Now")

Browser-session **admin** endpoints (not callable with API tokens — the
`rejectApiToken` guard applies, same as token management):

| Method | Path | Description |
|--------|------|-------------|
| `POST` | `/api/admin/update-now` | Start the in-panel update. Returns immediately (`202`). |
| `DELETE` | `/api/admin/update-status` | Dismiss the persisted update result shown on the dashboard. |

`GET /api/admin/version-check` now also returns:

- `updateSupported` (bool) — `true` only when the panel runs from a Git
  checkout that contains `panel-update.sh` (monorepo `panel/` layout or flat
  layout) and in-app updates are not disabled.
- `lastUpdate` (object | null) — contents of `.aegispanel-update-status.json`:
  `{ result: "success"|"failed", stage, fromVersion, toVersion, finishedAt, message }`.
  `null` when no update has run or the status was dismissed.

**What `POST /api/admin/update-now` does** (fire-and-forget; the panel
restarts at the end):

1. `git fetch --depth 1 origin main` and hard-reset the checkout
2. `npm install --omit=dev --no-audit --no-fund`
3. `node --check app.js` — a syntax failure **reverts** to the previous
   commit and does not restart the panel
4. `pm2 restart aegispanel --update-env`

Status codes: `202` started · `400` not a git checkout / updater missing ·
`403` in-app updates disabled or API token used · `409` update already in
progress. Responses: JSON.

**Environment variables**

- `PANEL_IN_APP_UPDATE=0` — disable the in-panel updater entirely
  (e.g. Docker/image deployments). The endpoint then returns `403`.
- `PANEL_PM2_NAME` — PM2 process name to restart (default `aegispanel`).
- `AEGISPANEL_BRANCH` — branch to track (default `main`).

**Files at the repo root** (untracked at runtime; both are git-ignored):

- `.aegispanel-update-status.json` — machine-readable result of the last update attempt.
- `.aegispanel-update.lock/` — update lock; auto-removed when the update ends,
  broken automatically after 10 minutes if stale.

Update log: `logs/update.log` (panel logs directory).
`.env`, `config.json`, and `database.db` are never touched (untracked). The
Wings daemon's `daemon/config.json` (node token) is likewise untracked and is
never reverted by `install.sh update` / `update-wings`; those commands also
snapshot the live config before pulling and restore it if it ever goes missing
or reverts to the shipped placeholder.

Running servers are not stopped by an update; only the panel restarts.
