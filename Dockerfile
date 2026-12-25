FROM mcr.microsoft.com/playwright:v1.66.1-noble
ENV NODE_ENV=production DATA_DIR=/data
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY src ./src
# Hosts mount volumes as root. Hand this one over, then run as an ordinary user.
CMD ["sh", "-c", "mkdir -p /data && chown -R pwuser:pwuser /data && exec setpriv --reuid=pwuser --regid=pwuser --init-groups node src/main.ts"]
