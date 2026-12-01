# The train tracker running as a Cloudflare Container.
# It holds the Kafka consumer open and serves the map over HTTP and WebSocket.
FROM node:22-slim

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY server.js ./
COPY src ./src
COPY public ./public
COPY data ./data

ENV NODE_ENV=production
ENV PORT=3000
# Heap stays well under this; capping it keeps the process inside a 1 GiB instance.
ENV NODE_OPTIONS=--max-old-space-size=400

EXPOSE 3000
CMD ["node", "server.js"]
