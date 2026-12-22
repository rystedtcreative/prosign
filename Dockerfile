FROM node:24-slim

ENV NODE_ENV=production
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY app.js ./
COPY config ./config
COPY db ./db
COPY middleware ./middleware
COPY public ./public
COPY routes ./routes
COPY scripts ./scripts
COPY services ./services
COPY views ./views
COPY mcp ./mcp

RUN mkdir -p /data/files /data/mail && chown -R node:node /app /data

USER node

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3000) + '/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "app.js"]
