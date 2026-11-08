# LTS (as of 2026/05)
FROM node:24

# Set production env
ARG NODE_ENV=production
ENV NODE_ENV=$NODE_ENV

# Copy package[-lock].json to install dependencies
COPY package*.json ./
RUN npm ci && npm cache clean --force

# ffmpeg for on-the-fly thumbnail generation
RUN apt-get update && apt-get install -y ffmpeg && apt-get clean && rm -rf /var/lib/apt/lists/*

# Copy everything else over
COPY . .

# Listen on 3232
EXPOSE 3232

# Let the app know we're in a Docker environment
ENV IS_DOCKER=1

# Ensure the main /Data directory exists, which is where the
# config and backup database will be stored.
RUN mkdir /Data

VOLUME [ "/Data" ]

# Run the app
CMD [ "node", "app.js" ]
