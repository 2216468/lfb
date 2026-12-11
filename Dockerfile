# Lightweight Funny Browser: zero npm dependencies, so the image is just Node + source.
FROM node:22-alpine
ENV NODE_ENV=production LFB_HOST=0.0.0.0 LFB_PORT=8080 LFB_DATA_DIR=/data
WORKDIR /app
COPY package.json ./
COPY server ./server
COPY public ./public
RUN mkdir -p /data && chown node:node /data
USER node
VOLUME ["/data"]
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=3s CMD wget -qO- --header="Host: localhost" http://127.0.0.1:8080/healthz || exit 1
CMD ["node", "server/index.js"]
