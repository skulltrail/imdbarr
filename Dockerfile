FROM oven/bun:1-alpine

WORKDIR /app

# Copy package files and install all dependencies (including dev)
COPY package.json bun.lock* ./
RUN bun install --frozen-lockfile

# Copy source and build
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN bun run build

# Remove dev dependencies for production
RUN rm -rf node_modules && bun install --frozen-lockfile --production

ENV NODE_ENV=production
RUN mkdir -p /data && chown bun:bun /data
ENV CACHE_DIR=/data
USER bun
EXPOSE 3000

CMD ["bun", "run", "dist/index.js"]
