FROM m.daocloud.io/docker.io/library/node:22-alpine

WORKDIR /app
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3000 \
    DATA_DIR=/app/data

COPY --chown=node:node package.json server.js poker.js ./
COPY --chown=node:node public/ ./public/
RUN mkdir /app/data && chown node:node /app/data

USER node
EXPOSE 3000
CMD ["node", "server.js"]
