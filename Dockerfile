FROM node:22-alpine
LABEL org.opencontainers.image.source="https://github.com/z354prance/hyperhaul" \
      org.opencontainers.image.description="Hyperhaul: self-hosted ledger for an OTR owner-operator" \
      org.opencontainers.image.licenses="UNLICENSED"
ENV NODE_ENV=production PORT=8080 DATA_DIR=/data NODE_NO_WARNINGS=1 PUID=1000 PGID=1000
# tesseract reads receipt photos so expenses can fill themselves in (runs on this server; nothing is sent anywhere)
RUN apk add --no-cache su-exec tesseract-ocr tesseract-ocr-data-eng
WORKDIR /app
# seed.json is optional: it is copied only if present next to this file
COPY server.js entrypoint.sh seed*.json ./
COPY public ./public
RUN chmod +x /app/entrypoint.sh && mkdir -p /data
VOLUME /data
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=3s CMD wget -qO- http://127.0.0.1:8080/api/health >/dev/null || exit 1
ENTRYPOINT ["/app/entrypoint.sh"]
