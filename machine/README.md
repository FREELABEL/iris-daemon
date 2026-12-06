# IRIS machine image

The image every rented IRIS computer boots (epic #194772): "an IRIS computer in the cloud" that a
customer opens from the IRIS iPhone app or IRIS Desktop exactly like their own computer.

It is the hand-built App Store review sandbox (`iris-review-sandbox`, #194721) packaged for a
provider such as Railway: the same three parts, configured from env instead of by hand.

| Part | What | Where |
|---|---|---|
| Daemon | this repo (the commit the image is built from) | Hive node, phone endpoint `127.0.0.1:3291`, relay tunnel |
| Engine | `iris-cli serve` from the IRIS Desktop Linux .deb (`DESKTOP_VERSION`, default 1.18.264) | `127.0.0.1:4096`, password in `~/.iris/desktop-engine.json` (0600) |
| CLI | IRIS CLI release (`IRIS_VERSION`, default 1.5.97), checksum-verified | `iris`, signed in as the customer |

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
| `IRIS_STARTER_KIT` | no (default `none`) | `business`, `builder` or `none` |
| `IRIS_MACHINE_SIZE` | no | `small`, `medium`, `large`. Informational: the provider sets the real limits |
| `PUSHER_KEY`, `PUSHER_CLUSTER` | no | task dispatch. The daemon also gets these from its first heartbeat |
| `IRIS_PHONE_ACCESS` | no (default `on`) | `off` to not turn phone access on at first boot |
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
| Non-root | `reviewer`, caps 0, no-new-privs | same: `iris` (uid 1000), every capability dropped (checked: CapEff/CapBnd 0) and no-new-privs. Only `tini` (PID 1) and the entrypoint run as root |
| Secrets | in `~/.iris` files | same, 0600; not in any argv, not in any process environment except the engine's own model key; never in logs (the daemon banner shows `node_live_…<last 4>`, iris-daemon#123) |
| Neighbours | own bridge network, inter-container traffic off | one Railway project per machine (`RailwayProvider`), so its private network has nobody else on it |
| Egress to private ranges | REJECTED in the container's netns (needs `NET_ADMIN`) | **not applied**: Railway grants no `NET_ADMIN`. The entrypoint tries and logs that it could not. The machine can reach anything public, which it needs to; there is no host LAN or tailnet behind it, which is what the rule protected on our host |
| Host | no host mounts, no Docker socket | not applicable (no host access on Railway) |
| Limits | 1 CPU, 2 GB, 512 pids, set by `docker run` | set by the Railway service size; `IRIS_MACHINE_SIZE` only records which |
| Inbound | no published ports | no domain, no port; only the relay reaches it, and only with a phone token (bad token: 401) |
| Who sees the env | the host's `docker inspect` | Railway project members (our platform account): the variables hold the customer's node key and SDK token |

The customer has a shell on their own machine, so they can read their own SDK token and node key.
That is by design: both belong to them and are scoped to their account and this node.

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
