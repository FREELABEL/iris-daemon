# The Hive relay on Fly.io (#194954, #194957) — the same relay/ code iris-hive-001 runs under systemd,
# hosted so phone access to every machine no longer depends on one box at home.
# Build from the repo root:  fly deploy --config relay/fly/fly.toml --dockerfile relay/fly/Dockerfile
FROM node:22-alpine

ARG LEGO_VERSION=4.21.0
RUN apk add --no-cache ca-certificates curl tini \
 && curl -fsSL "https://github.com/go-acme/lego/releases/download/v${LEGO_VERSION}/lego_v${LEGO_VERSION}_linux_amd64.tar.gz" \
    | tar -xz -C /usr/local/bin lego \
 && lego --version

WORKDIR /app
# The relay needs only Node's built-ins: no npm install, nothing from the daemon's dependencies.
COPY relay/ /app/relay/
COPY relay/fly/entrypoint.sh /app/entrypoint.sh
RUN chmod +x /app/entrypoint.sh

# Everything the relay keeps (its secret, its certificate, the takedown list) lives on the volume.
ENV HOME=/data \
    HIVE_RELAY_ZONES=hivemesh.net,irishive.net,t.heyiris.io \
    HIVE_RELAY_HOST=relay.t.heyiris.io \
    HIVE_RELAY_PORT=443

EXPOSE 443
ENTRYPOINT ["/sbin/tini", "--", "/app/entrypoint.sh"]
