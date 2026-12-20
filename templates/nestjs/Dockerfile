# The API, built and run on Node 24, as a user that is not root.
#
#   docker build -t my-api .
#   docker run --rm -e DATABASE_URL=... my-api node dist/migrate.js
#   docker run -d -p 3000:3000 -e DATABASE_URL=... my-api
#
# Run migrate before a new version takes traffic. Without DATABASE_URL the API
# still starts, and /health says no database is connected. The API docs at
# /docs are off here (NODE_ENV=production); -e API_DOCS=on turns them on.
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
