FROM node:24.23.0-alpine@sha256:da569d43a16b0fb87cfd57abdbf55e8bf7175a19683ebca4328bbddb68061a4c AS base
RUN apk add --no-cache --upgrade 'openssl>=3.5.10-r0' 'busybox>=1.37.0-r32' 'zlib>=1.4-r0'
WORKDIR /app

FROM base AS build
ENV DATABASE_URL=sqlserver://sql:1433;database=Roman
COPY package.json package-lock.json .npmrc ./
RUN npm ci
COPY . .
RUN npm run build:admin && npm prune --omit=dev

FROM base AS runtime
# The serving and migration entry points run Node directly. Package managers belong to the builder.
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack /opt/yarn-* \
    && rm -f /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /usr/local/bin/yarn /usr/local/bin/yarnpkg
LABEL org.vx.roman.persistence=sqlserver-blob
LABEL org.vx.roman.readiness=/health/ready
ENV NODE_ENV=production
ENV PORT=3000
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/build ./build
COPY --from=build /app/prisma ./prisma
COPY --from=build /app/dev/docker-start.mjs /app/dev/schema-compatibility.mjs /app/dev/serve.mjs ./dev/
COPY --from=build /app/admin/visualizations/blob-client.server.mjs ./admin/visualizations/
COPY --from=build /app/package.json /app/package-lock.json ./
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=6s --start-period=60s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + process.env.PORT + '/health/ready', {redirect:'error', signal:AbortSignal.timeout(5000)}).then(r=>process.exit(r.status===200?0:1),()=>process.exit(1))"]
CMD ["node", "dev/docker-start.mjs"]
