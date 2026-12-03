FROM node:22-alpine AS build
RUN apk add --no-cache openssl
WORKDIR /app
ENV DATABASE_URL=sqlserver://sql:1433;database=Roman
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build:admin && npm prune --omit=dev

FROM node:22-alpine AS runtime
LABEL org.vx.roman.database=sqlserver
LABEL org.vx.roman.media=blob
RUN apk add --no-cache openssl
WORKDIR /app
ENV NODE_ENV=production
ENV PORT=3000
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/build ./build
COPY --from=build --chown=node:node /app/prisma ./prisma
COPY --from=build --chown=node:node /app/dev/docker-start.mjs /app/dev/import-sqlite.mjs /app/dev/migrate-media.mjs /app/dev/sql-connection.mjs ./dev/
COPY --from=build --chown=node:node /app/admin/visualizations/blob-client.server.mjs ./admin/visualizations/
COPY --from=build --chown=node:node /app/package.json /app/package-lock.json ./
RUN mkdir -p /data && chown node:node /data
USER node
EXPOSE 3000
CMD ["node", "dev/docker-start.mjs"]
