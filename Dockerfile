# Build image for the Next.js application (server routes stay enabled: no static export).
# Debian slim is used instead of Alpine so that the Prisma engine and the
# PostgreSQL driver behave consistently with local development.

FROM node:22-bookworm-slim AS deps
WORKDIR /app
# The browser is installed in the runner below, where it is needed; downloading it
# here would only bloat the builder cache.
ENV PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1
COPY package.json package-lock.json ./
RUN npm ci

FROM node:22-bookworm-slim AS builder
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY . .
# The Prisma client is generated code, not committed: it must exist before building.
# NEXT_OUTPUT selects the standalone server output used by this image.
RUN npx prisma generate && NEXT_OUTPUT=standalone npm run build

# One-shot database tooling image, used by the `migrate` and `seed` services in
# compose.yaml. It is based on `builder` on purpose: prisma/seed.ts imports
# application modules (@/lib/db, @/modules/identity) and the generated Prisma
# client, so it needs the source tree, `tsx` and the Prisma CLI. Those layers are
# already built for the application, so this stage costs no extra build time, and
# the runner image stays free of the Prisma CLI (a dev dependency of about 210 MB
# that the standalone output does not trace).
# Migrations and the seed are applied from this image, never from a workstation.
FROM builder AS db-tools
WORKDIR /app
# The Debian slim image ships no OpenSSL, which the Prisma migration engine looks
# for: without it Prisma warns and falls back to an openssl-1.1.x build.
RUN apt-get update -y \
    && apt-get install -y --no-install-recommends openssl \
    && rm -rf /var/lib/apt/lists/*
# Default task; the seed service overrides it. The Prisma config imports
# "dotenv/config" and reads DATABASE_URL from the environment passed by compose:
# no secret lives in the image, and .env is excluded by .dockerignore.
CMD ["npx", "prisma", "migrate", "deploy"]

FROM node:22-bookworm-slim AS runner
WORKDIR /app
ENV NODE_ENV=production
# Chromium used by the quote PDF route. The browser and its system libraries are
# installed below, as root, then read by the unprivileged user.
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
RUN useradd --system --uid 1001 --create-home nextjs
COPY --from=builder --chown=nextjs:nextjs /app/.next/standalone ./
COPY --from=builder --chown=nextjs:nextjs /app/.next/static ./.next/static
# The standalone output keeps Playwright external; its CLI installs the matching
# Chromium and the Debian libraries it needs (fonts included). This adds roughly
# 300 MB to the image; it is the price of server-side PDF generation.
COPY --from=builder /app/node_modules/playwright ./node_modules/playwright
COPY --from=builder /app/node_modules/playwright-core ./node_modules/playwright-core
RUN node node_modules/playwright/cli.js install --with-deps chromium \
    && rm -rf /var/lib/apt/lists/*
# Names of the expected migrations, read by the diagnostics page to detect pending ones
# (SO-03). SQL files only, a few KB; the Prisma CLI stays out of this image.
COPY --from=builder --chown=nextjs:nextjs /app/prisma/migrations ./prisma/migrations

USER nextjs
EXPOSE 3000
CMD ["node", "server.js"]
