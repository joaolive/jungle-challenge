FROM oven/bun:1.4.5

WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile
COPY tsconfig.json ./
COPY mikro-orm.config.ts ./
COPY src ./src
COPY scripts ./scripts
COPY migrations ./migrations

USER bun
EXPOSE 3000
CMD ["bun", "run", "start"]
