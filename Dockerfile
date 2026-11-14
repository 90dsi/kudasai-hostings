# syntax=docker/dockerfile:1

FROM node:20-bookworm-slim

# Python is needed to install and run hosted bots.
RUN apt-get update \
    && apt-get install -y --no-install-recommends python3 python3-venv python3-pip ca-certificates \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Install Node dependencies first (better layer caching).
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

# Copy the rest of the app.
COPY . .

# Make sure the storage directories exist. Mount a persistent volume here in production.
RUN mkdir -p storage/bots storage/tmp storage/logs

ENV NODE_ENV=production
ENV PORT=3000
EXPOSE 3000

CMD ["node", "server/index.js"]
