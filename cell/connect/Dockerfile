# 1Password Connect in one container for the cells: its two programs share one data folder, which two Railway services cannot.
# It holds no secret: the credentials come in as OP_SESSION. It keeps nothing: it reads the vault again at each start.
FROM 1password/connect-sync:1.8.2 AS sync
FROM 1password/connect-api:1.8.2 AS api
FROM node:22-bookworm-slim
COPY --from=sync /bin/connect-sync /usr/local/bin/
COPY --from=api /bin/connect-api /usr/local/bin/
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates && rm -rf /var/lib/apt/lists/*
COPY start.mjs /start.mjs
USER node
RUN mkdir -p ~/.op/data && chmod -R 700 ~/.op
CMD ["node", "/start.mjs"]
