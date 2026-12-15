# IRIS machine image

The image every rented IRIS computer boots (epic #194772): "an IRIS computer in the cloud" that a
customer opens from the IRIS iPhone app or IRIS Desktop exactly like their own computer.

It is the hand-built App Store review sandbox (`iris-review-sandbox`, #194721) packaged for a
provider such as Railway: the same three parts, configured from env instead of by hand.

| Part | What | Where |
|---|---|---|
| Daemon | this repo (the commit the image is built from) | Hive node, phone endpoint `127.0.0.1:3291`, relay tunnel |
| Engine | `iris-cli serve` from the IRIS Desktop Linux .deb (`DESKTOP_VERSION`, default 1.18.296) | `127.0.0.1:4096`, password in `~/.iris/desktop-engine.json` (0600) |
| CLI | IRIS CLI release (`IRIS_VERSION`, default 1.5.108), checksum-verified | `~/.iris/bin/iris`, owned by `iris`, signed in as the customer; updates itself |

The CLI lives at `~/.iris/bin/iris` (first on `PATH`), a file the service user owns, so `iris update`
and the fleet maintenance task can replace it (#196152). The image keeps a read-only copy at
`/opt/iris-machine/cli/iris`; on every boot the supervisor copies it there when the home has no CLI, a
symlink (volumes from images up to 1.0.9 linked to a root-owned `/usr/local/bin/iris`, where every
update failed with `EACCES`), or an older CLI than the image's. A CLI that updated itself past the
image is kept. `/usr/local/bin/iris` is a wrapper that runs the user's CLI (or the image's copy for
a user who cannot read `~/.iris`, such as `iris-agent`).

The CLI's own `iris serve` is the wrong server for this (it answers `/global/health` with HTML);
the engine has to be the Desktop sidecar.

Image: `ghcr.io/freelabel/iris-machine` (built by `.github/workflows/machine-image.yml`).
The platform boots `COMPUTE_NODE_IMAGE`; set it to a version tag (`:X.Y.Z`), not `:latest`.

## Boot contract: env in, nothing else

| Variable | Required | What it is |
|---|---|---|
| `IRIS_API_URL` | yes (default `https://freelabel.net`) | the platform API the daemon talks to |
| `NODE_API_KEY` | yes | the node credential `ComputeNode::register()` issued for this machine. Without it the daemon enrolls a new node from the SDK token |
| `IRIS_API_KEY` | yes | the customer's machine-scoped SDK token: the engine's model calls (provider `iris`) and every `iris` command |
| `IRIS_USER_ID` | yes | the customer's user id |
| `IRIS_MACHINE_NAME` | yes | node name, and the phone tunnel name `<name>-phone`. Relay names are first come, first served, so make it unique (e.g. include the lease id). Slugged to `[a-z0-9-]`, 40 chars |
| `IRIS_STARTER_KIT` | no (default `none`) | `business`, `builder`, `desktop` or `none` (`desktop` needs the image built with `DESKTOP=1`) |
| `IRIS_MACHINE_SIZE` | no | `small`, `medium`, `large`. Informational: the provider sets the real limits |
| `PUSHER_KEY`, `PUSHER_CLUSTER` | no | task dispatch. The daemon also gets these from its first heartbeat |
| `IRIS_PHONE_ACCESS` | no (default `on`) | `off` to not turn phone access on at first boot |
| `IRIS_INSTALL_APT` | no | Debian packages, space- or comma-separated (`iris hive rent --packages`). Installed as root at boot, keys stripped; a redeploy loses them, so they are reinstalled on any boot where one is missing |
| `IRIS_INSTALL_BREW` | no | Homebrew formulae (`--brew`). Homebrew is cloned into `/home/linuxbrew/.linuxbrew`, a link to `/data/linuxbrew`, the first time; kept across redeploys |
| `IRIS_INSTALL_AGENTS` | no | `claude`, `codex` (`--agents`), from their official npm packages into `/data/tools`; kept across redeploys. `iris` is always there |
| `IRIS_EGRESS_LOCK` | no (default `auto`) | `off` to skip the egress rules where they would apply |

On every boot `configure.js` (as `iris`) writes these into `~/.iris/sdk/.env`, `~/.iris/config.json`
and `~/.iris/machine.json`, all 0600, and never prints a value. The env wins over the files (a key
rotated on the platform takes effect at the next deploy; a new node key drops the cached node id);
a value missing from the env keeps what the file had. The entrypoint then removes
`NODE_API_KEY` and `IRIS_API_KEY` from the environment everything else inherits: the daemon reads
the node key from `config.json`, and the engine gets `IRIS_API_KEY` in its own environment only.

First boot, after the daemon is up:
1. `iris hive phone on --yes --name <machine>-phone` (falls back to `<machine>-u<user>-phone` if the
   name is taken). Done once: if the customer turns it off later, it stays off. While it is on, the
   daemon reopens the tunnel from `~/.iris/phone.json` on every boot.
2. The starter kit, below.

Nothing listens publicly. The daemon dials out to the API, Pusher and the Hive relay; the phone
reaches the machine at `https://<machine>-phone.hivemesh.net` through the relay. The image has no
`EXPOSE`, and the Railway service needs no domain and no port.

## Starter kits

One small file per kit in `kits/<kit>.json`: `files` (folders under `kits/files/` copied into the
home, never overwriting) and `playbooks` (installed with `iris playbook install <name> --global`).
`kit-apply.js` records progress in `~/.iris/machine/kit-state.json`: a playbook that failed is
retried next boot, one that installed is never reinstalled, and switching kits later adds the new
one without removing anything.

| Kit | Files | Playbooks |
|---|---|---|
| `none` | `~/projects/welcome` | none |
| `business` | `~/projects/welcome`, `~/projects/business` (README, sample `customers.csv`) | getting-started-with-iris, price-your-business, bills-to-books, iris-agreements, editorial-ad |
| `builder` | `~/projects/welcome`, `~/projects/hello-app` (README, `hello.py`, `index.html`) | getting-started-with-iris, build-your-own-app, genesis-sdk, hive-scripts, architecture-review |

All playbooks are published `public`, so any account can install them.

TODO (agents): `iris agents create` makes an account-level platform agent, not something on the
machine, so a boot must not mint them (a redeploy would create duplicates). Kits carry an empty
`agents` list until there is an idempotent "install agent pack" command; until then agents belong
to the platform side of renting.

## Storage

One volume at `/data`. `HOME` is `/data/home`, so `~/.iris` (sign-in, node identity, chats, playbooks,
engine data under `~/.iris/xdg`) and `~/projects` survive restarts and redeploys. Railway mounts
volumes root-owned: the entrypoint (root) chowns `/data` and `/data/home`, and the whole home only
when it is not already owned by `iris` (first boot), so a large volume still boots fast. With no
volume the machine works but forgets everything on redeploy.

## Isolation

What holds on Railway, compared with the sandbox on iris-hive-001:

| | Sandbox (Docker on our host) | Railway |
|---|---|---|
| Non-root | `reviewer`, caps 0, no-new-privs | `iris` (uid 1000), no effective capability, bounding set `setuid,setgid,audit_write` for its one sudo to `iris-agent`; no-new-privs on everything but the engine. The agent runs as `iris-agent` (below). Only `tini` (PID 1) and the entrypoint run as root |
| Secrets | in `~/.iris` files | same, 0600; not in any argv, not in any process environment except the engine's own model key; never in logs (the daemon banner shows `node_live_…<last 4>`, iris-daemon#123) |
| Neighbours | own bridge network, inter-container traffic off | one Railway project per machine (`RailwayProvider`), so its private network has nobody else on it |
| Egress to private ranges | REJECTED in the container's netns (needs `NET_ADMIN`) | **not applied**: Railway grants no `NET_ADMIN`. The entrypoint tries and logs that it could not. The machine can reach anything public, which it needs to; there is no host LAN or tailnet behind it, which is what the rule protected on our host |
| Host | no host mounts, no Docker socket | not applicable (no host access on Railway) |
| Limits | 1 CPU, 2 GB, 512 pids, set by `docker run` | set by the Railway service size; `IRIS_MACHINE_SIZE` only records which |
| Inbound | no published ports | no domain, no port; only the relay reaches it, and only with a phone token (bad token: 401) |
| Who sees the env | the host's `docker inspect` | Railway project members (our platform account): the variables hold the customer's node key and SDK token |

The owner has a shell on their own machine (as `iris`), so they can read their own SDK token and
node key. That is by design: both belong to them and are scoped to their account and this node. The
**agent** is different: on a shared machine anyone on it can prompt it, so it must not reach them.

## Keys out of the agent's reach (#195839)

Two OS users. `iris` (uid 1000) runs the engine, the daemon and holds every key. `iris-agent`
(uid 1001, home `/data/agent`) runs the agent's commands. They share only the project folders.

| | iris | iris-agent |
|---|---|---|
| `~/.iris` (sign-in, node key, engine password, chats) | 0700, files 0600 | no access |
| `$HOME` (`/data/home`) | 0711 | may pass through, cannot list |
| `~/projects`, `~/iris-space` | 2770 `iris:iris-projects` (setgid) | read/write (group `iris-projects`) |
| engine's `/proc/<pid>/environ` (`IRIS_API_KEY`, engine password) | readable | no: another uid (and not ptrace-able) |
| daemon API `127.0.0.1:3200` | yes | `GET /health` only, everything else 403 (`IRIS_DAEMON_LOCAL_UIDS=self`, daemon/local-peer.js) |
| engine `127.0.0.1:4096` | with the password in `~/.iris` | 401 (no password) |
| sudo | to `iris-agent` only (`/etc/sudoers.d/iris-agent`) | none |

- The supervisor exports `IRIS_AGENT_USER=iris-agent` and `IRIS_AGENT_RUN=/usr/local/bin/iris-agent-run`
  to the engine only. The engine's shell tool runs agent commands through it (or `sudo -n -u iris-agent`),
  and scrubs secrets from the tool env itself. `iris-agent-run` = `sudo -n -u iris-agent -H -- setpriv
  --no-new-privs -- <cmd>`: sudo resets the environment, sets umask 007 (shared files stay readable by
  the engine), and the command can never gain privileges. To stop one: `iris-agent-run kill -TERM -- -<pgid>`
  (iris cannot signal iris-agent's processes directly; sudo relays TERM/INT/HUP).
- Which folders members may open: the daemon's space sync writes `~/.iris/shared-folders` (one absolute
  path per line, 0600, atomically) after every sync — the platform's projects on this machine, all under
  `~/iris-space` (2770, group `iris-projects`, so iris-agent reads and writes them). A project that comes
  off drops out of the file in the same run that deletes its folder. The engine also accepts
  `IRIS_SHARED_FOLDERS` (`:`-separated).
- `sudo` is the only set-uid program in the image; every other set-uid/set-gid bit is removed at build.
- No-new-privs: the entrypoint no longer sets it for everything (it is inherited, and would stop the
  engine's sudo); the supervisor sets it for the daemon, configure, the phone step and the kit. The
  capability bounding set of every `iris` process is `setuid,setgid,audit_write` (what sudo needs); `iris`
  itself holds none. Do not run the container with `no-new-privileges` (`run-local.sh` no longer does).
- `/proc` is not remounted with `hidepid` (that needs `CAP_SYS_ADMIN`, which Railway does not grant):
  uid separation is what protects `/proc/<pid>/environ`. The agent can see that processes exist and their
  command lines, which is why no secret is ever on a command line.
- Every boot checks it: `~/.iris/machine/agent-isolation.json` says `isolated: true|false`. If sudo cannot
  switch users on a platform, the engine starts without `IRIS_AGENT_USER` (as before) and the log says
  `WARNING: agent isolation OFF`.
- A volume from before this change: the entrypoint shares `~/projects` and `~/iris-space` with the group
  once (marker `/data/.iris-shared-projects-v1`).
- Proof, against a running container: `machine/test/agent-isolation.sh <container> <env-file>` plays the
  agent the way the engine runs it (`env; cat /proc/*/environ`, the key files, the daemon API, sudo) and
  fails if any key or the engine password is visible.

## The machine's own key (#195866)

`IRIS_API_KEY` on a shared machine is its own limited key (`iris_mk_…`, abilities set by the owner,
or Full access), not the owner's sign-in. When the platform re-mints it (a node-key rotation, or the
owner revoking it: the old one answers 401 `invalid_machine_key`), the daemon collects the new one
once with its node key (`POST /api/v6/nodes/{id}/access/key/claim`), writes it to `~/.iris/sdk/.env`
(0600, atomic) and writes `~/.iris/machine/restart-engine`; the supervisor then restarts the engine
(TERM, then the usual restart with the new key). It asks at start, after a node-key rotation, and
whenever a script or the space sync reports `invalid_machine_key`, at most once a minute. 404 (nothing
waiting, or an older platform) changes nothing. A script refused for a missing ability gets
`[IRIS] This needs Full access on this computer …` in its output. A machine key cannot re-register a
node: after a node-key rotation without an owner sign-in on the machine, the daemon reports
"machine key changed — owner must re-connect".

Note: `configure.js` still lets the boot env win, so a redeploy with an old `IRIS_API_KEY` in the
provider's variables writes that key back; the platform should update the variable when it re-mints.

## Restarts

`tini` is PID 1 (reaps zombies, forwards SIGTERM). `supervisor.sh` restarts the engine (5 s) or
the daemon (10 s) if either exits. A container restart reruns configure (idempotent), skips the
first-boot phone step, and the kit step finds nothing to do. The relay tunnel is back within about
a minute.

## Build, test, run

    node --test machine/test/machine.test.js                      # boot contract, kits, scripts parse
    docker build -f machine/Dockerfile -t iris-machine:dev .        # from the repo root
    machine/run-local.sh iris-machine-test iris-machine:dev ./machine.env   # env file mode 0600
    MACHINE_TOKEN_FILE=~/.iris/<token> MACHINE_USER_ID=<id> MACHINE_NODE=iris-machine-test \
      python3 -I machine/verify.py --chat                         # the phone's path, from outside

`run-local.sh` runs it the way Railway does: one volume at `/data`, the env file, no extra
capabilities, no ports. Never put a token on a command line; write the env file through stdin
(`… | ssh host 'umask 077; cat > machine.env'`).

## Debugging a machine

    docker logs <machine>                          # supervisor: configure, starts, phone, kit
    ~/.iris/logs/{daemon,engine,machine}.log       # inside, as iris
    iris hive phone status
    cat ~/.iris/machine.json ~/.iris/machine/kit-state.json
