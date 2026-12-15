# Build context: the repository root (docker build -f conformance/worker/Dockerfile .).
FROM node:24.22.3-bookworm-slim AS build
RUN npm install -g pnpm@12.23.0
WORKDIR /src
COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN pnpm build

FROM node:24.22.3-bookworm-slim
WORKDIR /app
# The worker reaches the SDK through the package's own name (package.json "exports").
COPY package.json ./
COPY --from=build /src/dist ./dist
COPY conformance/worker/*.ts ./conformance/worker/
USER node
# Exec form: node is PID 1 and receives SIGTERM.
CMD ["node", "conformance/worker/main.ts"]
