FROM node:24.23.0-alpine AS builder

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY tsconfig.json ./
COPY src/ src/
RUN npx tsc

FROM node:24.23.0-alpine

WORKDIR /app

RUN addgroup --system --gid 1001 nodejs && \
    adduser --system --uid 1001 auth

# Keep package metadata readable by the runtime user when the checkout has a strict umask.
COPY --chmod=0444 package.json package-lock.json ./
RUN npm ci --omit=dev

COPY --from=builder /app/dist/ dist/

USER auth
EXPOSE 8081
CMD ["node", "dist/index.js"]
