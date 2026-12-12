# The Hive relay on Fly.io (#194957) — the always-on CLOUD relay. Build from the repo root:
#   fly deploy --config relay/fly/fly.toml --dockerfile relay/fly/Dockerfile
FROM node:22-alpine
ARG LEGO_VERSION=4.21.0
RUN apk add --no-cache openssl ca-certificates curl tini \
 && curl -fsSL "https://github.com/go-acme/lego/releases/download/v${LEGO_VERSION}/lego_v${LEGO_VERSION}_linux_amd64.tar.gz" | tar -xz -C /usr/local/bin lego \
 && lego --version
WORKDIR /app
COPY relay ./relay
RUN chmod +x relay/fly/entrypoint.sh
ENTRYPOINT ["/sbin/tini", "-s", "--", "/app/relay/fly/entrypoint.sh"]
