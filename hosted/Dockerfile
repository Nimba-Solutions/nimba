# The website and the worker of Nimba Publisher. Build it from the root of the repository:
#   docker build -f hosted/Dockerfile -t nimba-publisher .
FROM node:22-slim AS build
WORKDIR /app
COPY package.json package-lock.json .npmrc ./
RUN npm ci --ignore-scripts
COPY tsconfig*.json ./
COPY scripts/install.mjs scripts/install.d.mts scripts/
COPY src src
COPY hosted hosted
RUN npm run build && npm prune --omit=dev --ignore-scripts

FROM node:22-slim
LABEL org.opencontainers.image.licenses="MIT"
ENV NODE_ENV=production HOST=0.0.0.0 PORT=3000 RELEASES_DIR=/releases
WORKDIR /app
COPY --from=build /app/package.json ./
COPY LICENSE ./
COPY --from=build /app/node_modules node_modules
COPY --from=build /app/dist dist
COPY --from=build /app/scripts/install.mjs scripts/
RUN mkdir /releases && chown node:node /releases \
  && chmod +x dist/server/hosted/index.js && ln -s /app/dist/server/hosted/index.js /usr/local/bin/nimba-publisher
USER node
VOLUME /releases
EXPOSE 3000
ENTRYPOINT ["nimba-publisher"]
CMD ["web"]
