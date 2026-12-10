FROM node:24-alpine AS builder
WORKDIR /app

COPY package.json ./
COPY server/package.json ./server/
COPY web/package.json ./web/

RUN npm install && npm --prefix server install && npm --prefix web install

COPY server ./server
COPY web ./web

RUN npm run build

FROM node:24-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production
ENV PORT=4100
ENV HOST=0.0.0.0
ENV DATA_DIR=/app/data

COPY --from=builder /app/server/package.json ./server/package.json
COPY --from=builder /app/server/node_modules ./server/node_modules
COPY --from=builder /app/server/dist ./server/dist
COPY --from=builder /app/web/dist ./web/dist

RUN mkdir -p /app/data
EXPOSE 4100

CMD ["node", "server/dist/index.js"]
