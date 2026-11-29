# IRIS machine — the image every rented IRIS computer boots (epic #194772).
#
# A customer opens it from the IRIS iPhone app or IRIS Desktop exactly like their own computer:
# it is a Hive node (this repo's daemon), with phone access on, running the same engine IRIS
# Desktop runs (`iris-cli serve`), signed in as the customer. Packaged from the hand-built
# prototype `iris-review-sandbox` (#194721). See machine/README.md for the boot contract.
#
# Build from the REPO ROOT so the daemon in the image is this commit:
#   docker build -f machine/Dockerfile -t iris-machine:dev .
ARG NODE_IMAGE=node:22-bookworm-slim

# ── the daemon (this repo), dependencies built where a compiler exists ──
FROM ${NODE_IMAGE} AS daemon
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates python3 make g++ \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /opt/iris-daemon
COPY package.json package-lock.json ./
# No browsers: rented machines do not run the daemon's browser lanes in v1.
ENV PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1
RUN npm ci --omit=dev --no-audit --no-fund
COPY . .
RUN test -f daemon.js && test -f daemon/phone-endpoint.js && node --check daemon.js \
 && rm -rf machine tests test .github

# ── the IRIS CLI release binary, checksum-verified ──
FROM ${NODE_IMAGE} AS cli
ARG TARGETARCH
ARG IRIS_VERSION=1.5.80
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl && rm -rf /var/lib/apt/lists/*
WORKDIR /cli
RUN arch="$( [ "${TARGETARCH:-amd64}" = "arm64" ] && echo arm64 || echo x64 )" \
 && base="https://github.com/FREELABEL/iris-opencode/releases/download/v${IRIS_VERSION}" \
 && curl -fsSL "$base/iris-linux-${arch}.tar.gz" -o iris.tgz \
 && curl -fsSL "$base/iris-linux-${arch}.tar.gz.sha256" -o iris.sha \
 && echo "$(awk '{print $1}' iris.sha)  iris.tgz" | sha256sum -c - \
 && tar -xzf iris.tgz && test -x iris && ./iris --version

# ── the engine: the sidecar IRIS Desktop runs (`iris-cli serve`), from the desktop .deb ──
# The CLI's own `iris serve` is a different (v2 web) server: it answers /global/health with HTML.
FROM ${NODE_IMAGE} AS engine
ARG TARGETARCH
ARG DESKTOP_VERSION=1.18.238
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl && rm -rf /var/lib/apt/lists/*
WORKDIR /e
RUN arch="$( [ "${TARGETARCH:-amd64}" = "arm64" ] && echo arm64 || echo x64 )" \
 && curl -fsSL "https://github.com/FREELABEL/iris-opencode/releases/download/desktop-v${DESKTOP_VERSION}/IRIS-tauri-linux-${arch}.deb" -o iris.deb \
 && dpkg-deb -x iris.deb x && install -m 755 x/usr/bin/iris-cli /e/iris-cli && rm -rf x iris.deb \
 && ./iris-cli --version

# ── the machine ──
FROM ${NODE_IMAGE}
ARG IRIS_VERSION=1.5.80
ARG DESKTOP_VERSION=1.18.238
ARG MACHINE_REVISION=dev
# iptables is for the best-effort egress lock (works only where the platform grants NET_ADMIN).
RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates curl git tmux iptables procps less nano ripgrep python3 tini util-linux \
 && rm -rf /var/lib/apt/lists/* \
 && (userdel -r node 2>/dev/null; groupdel node 2>/dev/null; true) \
 && groupadd -g 1000 iris && useradd -M -d /data/home -u 1000 -g 1000 -s /bin/bash iris
COPY --from=cli /cli/iris /usr/local/bin/iris
COPY --from=engine /e/iris-cli /usr/local/bin/iris-cli
COPY --from=daemon --chown=1000:1000 /opt/iris-daemon /opt/iris-daemon
COPY machine/rootfs/ /opt/iris-machine/
COPY machine/kits/ /opt/iris-machine/kits/
RUN chmod 755 /opt/iris-machine/*.sh \
 && printf '{"image_revision":"%s","iris_cli":"%s","desktop_engine":"%s"}\n' \
      "$MACHINE_REVISION" "$IRIS_VERSION" "$DESKTOP_VERSION" > /opt/iris-machine/VERSION.json \
 && mkdir -p /data/home && chown 1000:1000 /data /data/home
# Everything the customer keeps lives on the one volume at /data: HOME is on it, so ~/.iris
# (sign-in, node identity, chats, playbooks) and ~/projects survive restarts and redeploys.
ENV HOME=/data/home \
    XDG_DATA_HOME=/data/home/.iris/xdg/data \
    XDG_STATE_HOME=/data/home/.iris/xdg/state \
    XDG_CONFIG_HOME=/data/home/.iris/xdg/config \
    XDG_CACHE_HOME=/data/home/.iris/xdg/cache \
    ENGINE_PORT=4096 \
    IRIS_MACHINE=1
LABEL org.opencontainers.image.source="https://github.com/FREELABEL/iris-daemon" \
      org.opencontainers.image.description="IRIS machine: a rented IRIS computer (Hive node + IRIS Desktop engine + phone access)" \
      org.opencontainers.image.licenses="NOASSERTION"
WORKDIR /data/home
# No EXPOSE: nothing listens publicly. The daemon dials out to the Hive relay and Pusher; the
# engine (4096) and the phone endpoint (3291) bind 127.0.0.1 only.
ENTRYPOINT ["/usr/bin/tini", "-g", "--", "/opt/iris-machine/entrypoint.sh"]
