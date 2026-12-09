FROM mirror.gcr.io/library/node:22-alpine

WORKDIR /app
COPY package.json ./package.json
COPY src ./src

ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=8080
ENV STORAGE_MODE=firestore

EXPOSE 8080
CMD ["node", "src/node-server.js"]
