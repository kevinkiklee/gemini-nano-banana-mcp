FROM node:22-alpine AS builder

LABEL org.opencontainers.image.source="https://github.com/kevinkiklee/gemini-nano-banana-mcp"
LABEL org.opencontainers.image.description="MCP server for image generation via Google Gemini Nano Banana models"
LABEL org.opencontainers.image.licenses="MIT"

WORKDIR /build
COPY package.json pnpm-lock.yaml ./
RUN corepack enable && pnpm install --frozen-lockfile
COPY tsconfig.json ./
COPY src ./src
RUN pnpm build

# ---

FROM node:22-alpine

RUN corepack enable
WORKDIR /home/node/app

COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile --prod

COPY --from=builder /build/dist ./dist
# Pre-create the default output directory under $HOME so the first tool call
# doesn't need to mkdir at root; the default Zod schema is `~/generated-images/`.
RUN mkdir -p /home/node/generated-images && chown -R node:node /home/node

USER node
ENV NODE_ENV=production
ENV PORT=3000
EXPOSE 3000

# Use node directly so the healthcheck does not depend on busybox `wget`
# being available in the base image — keeps the check portable across
# Alpine variants.
HEALTHCHECK --interval=30s --timeout=5s --start-period=5s \
  CMD node -e "fetch('http://localhost:'+(process.env.PORT||3000)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "dist/server/http.js"]
