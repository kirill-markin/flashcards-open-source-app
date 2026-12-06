FROM node:24.23.0-alpine AS builder

WORKDIR /app

COPY package.json package-lock.json ./
COPY scripts/patch-just-bash.mts scripts/
RUN npm ci

COPY tsconfig.json ./
COPY src/ src/
RUN npx tsc

FROM node:24.23.0-alpine

WORKDIR /app

RUN addgroup --system --gid 1001 nodejs && \
    adduser --system --uid 1001 backend

# Keep package metadata readable by the runtime user when the checkout has a strict umask.
COPY --chmod=0444 package.json package-lock.json ./
COPY scripts/patch-just-bash.mts scripts/
RUN npm ci --omit=dev

COPY --from=builder /app/dist/ dist/

USER backend
EXPOSE 8080
CMD ["node", "dist/entrypoints/index.js"]
