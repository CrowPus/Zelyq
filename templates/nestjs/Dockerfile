# The API, built and run on Node 24, as a user that is not root.
#
#   docker build -t my-api .
#   docker run --rm -e DATABASE_MIGRATE_URL=... -e DATABASE_URL=... -e JOBS_DATABASE_URL=... my-api node dist/migrate.js
#   docker run -d -p 3000:3000 -e DATABASE_URL=... -e JOBS_DATABASE_URL=... my-api
#   docker run -d -e DATABASE_URL=... -e JOBS_DATABASE_URL=... my-api node dist/worker.js
#
# Run migrate before the new version takes traffic. The API alone does not
# need JOBS_DATABASE_URL; the worker does.
FROM node:24-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev --no-audit --no-fund

FROM node:24-bookworm-slim
ENV NODE_ENV=production PORT=3000 HOST=0.0.0.0
WORKDIR /app
COPY package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY migrations ./migrations
USER node
EXPOSE 3000
HEALTHCHECK --interval=10s --timeout=3s --start-period=20s CMD ["node", "-e", "fetch('http://127.0.0.1:' + process.env.PORT + '/health').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["node", "dist/main.js"]
