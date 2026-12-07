FROM oven/bun:1.4.4 AS bun
FROM node:24.22.2-bookworm
COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
RUN npm install --prefix /opt/convex --ignore-scripts --no-fund --no-audit convex@1.49.0
COPY build-worker-artifact.ts /opt/build-worker-artifact.ts
USER node
WORKDIR /work
