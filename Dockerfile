FROM node:20-alpine

WORKDIR /app

COPY package.json package-lock.json* ./
RUN apk add --no-cache --virtual .build-deps python3 make g++ \
  && npm ci --omit=dev \
  && apk del .build-deps

COPY server.js ./server.js
COPY views ./views
COPY public ./public

RUN mkdir -p /app/uploads

ENV NODE_ENV=production
ENV PORT=3000
ENV UPLOADS_DIR=/app/uploads
EXPOSE 3000

CMD ["node", "server.js"]
