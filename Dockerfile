FROM apify/actor-node:22

# Copy dependency manifests first for Docker layer caching
COPY --chown=myuser:myuser package*.json ./

# Install production dependencies only
RUN npm --quiet set progress=false \
    && npm ci --omit=dev --no-audit --no-fund \
    && echo "Node.js version: $(node --version)"

# Copy Actor source code and configuration
COPY --chown=myuser:myuser . ./

# The base image creates "myuser" but still defaults to root, so drop privileges explicitly
# (after "npm ci", which must replace the root-owned node_modules shipped in the base image)
USER myuser

CMD ["npm", "start", "--silent"]
