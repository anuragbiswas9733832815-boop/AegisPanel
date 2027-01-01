# Eggs (Docker) servers in AegisPanel

AegisPanel can run servers from **Pelican/Pterodactyl eggs** (imported under
Admin → Eggs) inside Docker containers. This document describes how they work,
how the runtime image (Node.js / Python / JDK version) is chosen, and what the
node agent does for permissions.

## Lifecycle

1. **Import** an egg under Admin → Eggs. The egg's install script runs only
   after an admin explicitly **trusts** it on the review card.
2. **Create** (Admin → Servers → Create): pick the egg-sourced type. The
   create page shows the egg's declared Docker images as a select and its
   user-viewable variables. The chosen image is stored in `servers.egg_config`.
3. **Install**: on create or reinstall the daemon runs the egg's install
   script in a throwaway container (`bash -c` semantics not applied — the
   script is piped to the egg's install entrypoint). Config files declared by
   the egg are auto-patched on every boot.
4. **Start**: the daemon runs
   `docker run --rm -i --network host -v <dir>:/home/container -v <dir>:/mnt/server -v <dir>:/data -w /home/container <image> /bin/bash -c '<startup>'`
   so bashisms and `$VAR` expansions in catalog startups work.

## Runtime image / version select (Pterodactyl-style)

Every egg declares a `docker_images` map — e.g. `NodeJS 22`, `NodeJS 24`,
`Python 3.12`, `Temurin JDK 21`. The select on the server's **Startup page**
(under the egg's runtime card) switches between them, restricted to exactly
that declared set. `Admin → Servers → Edit → Egg Runtime` can pick from the
same list (and the egg's current image if it is no longer declared). Applies
on the next start. Switching to an image whose major differs can break the
app's native modules — reinstall if the app misbehaves afterwards.

## Java Runtime (JDK) switch for Minecraft servers

Plain (non-egg, non-runtime) Minecraft servers have a Pterodactyl-style JDK
switch on the **Startup page** (and the Settings page): `System default
(java)` or a specific major — 8 / 11 / 16 / 17 / 21 / 25. The panel stores it
in `servers.java_version` and sends it with every start payload; the agent
resolves the matching interpreter on the node at boot (`java17` on `PATH`,
then `/usr/lib/jvm/*17*/bin/java`) and refuses to boot with a clear console
message when the picked major is missing — it never silently falls back to
another major. 1.16.5 and older → 8/11, 1.17–1.20.4 → 17, 1.20.5+ → 21.
The admin create page offers the same selector next to the version list for
new servers. Egg/runtime servers do not see it — their image selection
serves the same purpose.

### Updating an imported egg's image list

The image list shown to servers is the snapshot stored on the imported type
(`Admin → Server Types → edit`), **not** the live upstream catalog — refreshing
the catalog does not rewrite it. If the upstream egg added newer runtimes
(e.g. the legacy `parkervcp/yolks` Node images stop at `nodejs_21` while the
current `pelican-eggs/yolks` registry publishes `nodejs_20`…`nodejs_26`), edit
the imported type: **Admin → Server Types → edit → Docker images**. One
`Label = image` per line; the first line is the default for new servers. For
the stock Node.js generic egg, the quick-add buttons add:

```
Node.js 22 LTS = ghcr.io/pelican-eggs/yolks:nodejs_22
Node.js 24 LTS = ghcr.io/pelican-eggs/yolks:nodejs_24
Node.js 25 Current = ghcr.io/pelican-eggs/yolks:nodejs_25
```

Save, then the Startup page offers them immediately. Servers pinned to an
image that is removed later keep working — the server's current image stays a
selectable "(current)" entry and the startup save gate allows it.

## Permissions: who can write /home/container

The agent **verifies**, not just chowns. Before every egg start it picks
candidate uids (in priority order), chowns the tree to each, and then runs a
throwaway container that touches a file in the mount as that uid:

1. `EGG_CONTAINER_UID` / `EGG_CONTAINER_GID` (or `eggContainerUid` /
   `eggContainerGid` in the daemon's `config.json`) — explicit operator override.
2. The uid/gid the egg **image itself declares** in `Config.User` (numeric,
   or a name resolved through the image's `/etc/passwd`).
3. Stock yolks' `1000:1000`.

The first candidate whose **in-container write test passes** wins. The
outcome is printed in the server console on start, e.g.:
`[aegispanel] permission check: directory chowned to 1000:1000 — container write test passed (stock yolks default)`.
If the write test cannot pass for any candidate, the boot continues but the
console line says exactly what failed and which `sudo chown -R` fixes it —
you will never again see a cheerful "chowned" line followed by npm's `EACCES`.

- **Root agent** — full strategy above; one of the candidates almost always
  passes.
- **Non-root agent** (e.g. in the docker group) — the host cannot chown the
  tree, so a throwaway **root** container chowns it to the agent's own
  uid/gid, the runtime container is started with `--user <uid>:<gid>`, and
  the same in-container write test must pass — otherwise the console tells
  you the image's declared user differs from the agent's uid. Install still
  runs as image-default (root) because apt/apk need it.

If the image declares a non-1000 `Config.User` (custom or downstream images),
nothing needs to be configured — candidate (2) picks it up automatically.

## Notes & limits

- Hidden egg variables (`user_viewable: false`) never leave the panel — the
  Startup page renders them as locked placeholders and the save handler
  ignores anything that is not explicitly `user_editable`.
- `logs/latest.log` is a Minecraft concept. Egg containers log to the console
  stream only; after a crash the console may show the hint line instead of
  history.
- The Minecraft/jar path is untouched by all of this.

## Built-in runtimes without Docker (Static / Node.js / Python)

Servers created from **Static Website**, **Node.js App** or **Python App**
(Admin → Servers → Create → Apps & Sites) run directly on the node — no
Docker image is involved.

- **Python App** carries a Pterodactyl-style *runtime selection*: the create
  page (and the server's Settings page) offers `System default (python3)` and
  `3.8`…`3.13`. The panel stores the choice in `servers.python_version` and
  sends it with every start; the agent resolves the matching interpreter on
  the node (`python3.12` → `python3` fallback) and prints the outcome as the
  first console line.
- Dependencies install on **every start**, not only on reinstall, by
  dependency-file detection: `package.json` → `npm install --omit=dev`
  (nodeapp), `requirements.txt` → `pip install -r requirements.txt` into
  `.venv` (pythonapp; `--user` fallback). A failed install prints the error in
  the console and never blocks the boot. Static sites have no dependency file.
- The **Startup page** for an app runtime shows the matching App Runtime card
  (kind, Python interpreter select for pythonapp, dependency-install note)
  instead of the Minecraft properties editor.
- On **Reinstall**, if `requirements.txt` exists the agent creates (or reuses)
  a per-server virtualenv at `<dir>/.venv` and installs into it. This is what
  makes `pip install` work on modern Debian/Ubuntu (PEP 668 — plain
  system-wide pip is refused). If `venv` itself is unavailable, the agent
  falls back to `pip --user` and says so; the venv is also used automatically
  at start time when present.
- The default start command is `python3 app.py`. A generic first word
  (`python`, `python3`, `py`) is rewritten to the interpreter selected —
  including the venv python when it exists. Set something else (e.g.
  `gunicorn -b 0.0.0.0:${PORT} app:app`) in the Advanced section — explicit
  commands are left untouched.
- `pip`/`venv` need `python3-venv` on the node for the selected interpreter
  (`apt install python3-venv python3.12-venv` …). Without it you get the
  clear fallback path above, not a crash.
- Agent ≥ **1.4.0** is required for dependency-install-on-start, the JDK switch,
  and the runtime fixes below; ≥ 1.2.0 for the interpreter selection itself; older agents report "latest"
  for `python_version` as unknown and predate the venv handling entirely.

## Troubleshooting: the errors from a real node

Symptom → cause → fix, in the order they appear in the console.

1. **`npm warn EBADENGINE … required: node >=22.16, current: node v21.7.3`** —
   the server is still running the **Node 21** image. feather-nodes and helmet 9
   need Node ≥ 22.16, so npm cannot even install. Fix (no SSH needed):
   server **Startup page → Docker image (runtime version) → Node.js 24 LTS**
   (or Node.js 22 LTS) → **Switch** → **Start**. The options shown are exactly
   the egg's declared `docker_images`; if the import predates the
   22/24/25 images, add them first via **Admin → Server Types → edit → Docker
   images** (see *Updating an imported egg's image list* below). If the egg's
   stored images point at the retired `parkervcp/yolks` namespace, swap
   `parkervcp` → `pelican-eggs` for the same tags — both namespaces published
   the same yolks lineage, and the current registry serves `nodejs_20` through `nodejs_26`.
   When creating a new egg server, the image select on the create page shows
   the same declared set — pick the newest LTS there and the failure never
   happens.
2. **`npm error code EACCES … mkdir '/home/container/node_modules'`** — the
   process inside the container could not write the bind-mounted server
   directory. The agent now **verifies writability inside the container**
   before boot; read the first console line:
   - `[aegispanel] permission check: directory chowned to <uid>:<gid> — container write test passed (…)`
     → the mount is writable for the uid the container actually runs as;
     an EACCES after this means something else (e.g. the app itself drops to
     a different user, or a root-only file mode survived the chown). Check the
     file modes inside the directory (`find <dir> ! -writable -ls` on the
     node) and any `su-exec`/`gosu` in the app's start command.
   - `[aegispanel] WARNING: …` → the write test failed for every candidate uid.
     The line names the image's declared `Config.User` if it differs from
     yolks 1000. `docker image inspect --format '{{.Config.User}}' <image>` on
     the node shows it. Set `EGG_CONTAINER_UID`/`EGG_CONTAINER_GID` accordingly
     in the agent config, or `sudo chown -R <uid>:<gid> <dir>` manually and
     start again. The agent must be **restarted after pulling** new code for
     any of this to help, and it needs Docker access (root, or the `docker`
     group) for the throwaway containers.
3. **`ts-node … Cannot read properties of undefined (reading 'fileExists')`** —
   a **cascade** of (2): `npm install` died with EACCES, so `node_modules` was
   never created and ts-node cannot load the `typescript` package beside it.
   Fix (2) first. If it persists, the app needs `typescript` installed
   (dependency or devDependency) or a plain `npm start`.
4. `[✓ Server start]` followed by an immediate crash — the panel reports
   success at spawn time; the crash above it is the real state.
