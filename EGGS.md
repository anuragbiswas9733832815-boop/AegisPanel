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
