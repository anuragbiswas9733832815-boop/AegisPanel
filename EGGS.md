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

## Permissions: who can write /home/container

- **Root agent** — the agent chowns the server tree to uid/gid 1000 before
  every egg start (stock yolks run as uid 1000). Root-owned files from the
  install container are handed over automatically.
- **Non-root agent** (e.g. in the docker group) — the host cannot chown the
  tree, so a throwaway **root** container chowns it to the agent's own
  uid/gid, and the runtime container is started with `--user <uid>:<gid>` so
  the two match. Install still runs as image-default (root) because apt/apk
  need it.

If the egg container ever fails with `EACCES` again, the agent log now says
exactly what failed and prints the fix command. `EGG_CONTAINER_UID` /
`EGG_CONTAINER_GID` (or `eggContainerUid` / `eggContainerGid` in the daemon's
`config.json`) override the uid for the root-agent path.

## Notes & limits

- Hidden egg variables (`user_viewable: false`) never leave the panel — the
  Startup page renders them as locked placeholders and the save handler
  ignores anything that is not explicitly `user_editable`.
- `logs/latest.log` is a Minecraft concept. Egg containers log to the console
  stream only; after a crash the console may show the hint line instead of
  history.
- The Minecraft/jar path is untouched by all of this.

## Troubleshooting: the errors from a real node

Symptom → cause → fix, in the order they appear in the console.

1. **`npm warn EBADENGINE … required: node >=22.16, current: node v21.7.3`** —
   the server is still running the **Node 21** image. feather-nodes and helmet 9
   need Node ≥ 22.16, so npm cannot even install. Fix (no SSH needed):
   server **Startup page → Docker image (runtime version) → Node.js 24 LTS**
   (or Node.js 22 LTS) → **Switch** → **Start**. The options shown are exactly
   the egg's declared `docker_images`; the panel does not add or manage them.
2. **`npm error code EACCES … mkdir '/home/container/node_modules'`** — the
   process inside the container cannot write the bind-mounted server directory.
   Since the agent now injects a status line into the egg console, the **first
   line of the console** says what happened:
   - `[aegispanel] permission check: directory chowned to …` → permissions were
     fixed automatically; an EACCES after this means something else is wrong.
   - `[aegispanel] WARNING: …` → the fix failed; the line includes the exact
     `docker run --rm --user 0:0 -v "<dir>:/d" <image> chown -R uid:gid /d`
     command to run on the node. Two prerequisites that are easy to miss: the
     agent must be **restarted after the panel/agent code is updated**
     (`git pull` + restart the agent process), and the agent needs Docker
     access (root, or the `docker` group) for the throwaway-root-container
     helper. Also make sure the agent that runs on the node was itself pulled —
     the panel and the agent are deployed separately.
3. **`ts-node … Cannot read properties of undefined (reading 'fileExists')`** —
   a **cascade** of (2): `npm install` died with EACCES, so `node_modules` was
   never created and ts-node cannot load the `typescript` package beside it.
   Fix (2) first. If it persists, the app needs `typescript` installed
   (dependency or devDependency) or a plain `npm start`.
4. `[✓ Server start]` followed by an immediate crash — the panel reports
   success at spawn time; the crash above it is the real state.
