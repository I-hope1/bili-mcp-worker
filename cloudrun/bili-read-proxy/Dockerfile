FROM mirror.gcr.io/library/node:22-alpine

RUN apk add --no-cache ffmpeg

WORKDIR /app
COPY server.mjs ./server.mjs

ENV HOST=0.0.0.0
ENV PORT=8080
ENV REQUIRE_TOKEN=1

EXPOSE 8080
CMD ["node", "server.mjs"]
