# The production image (railway.json tells Railway to build it). The Playwright base carries the
# headless Chromium that matches the pinned "playwright" package, its system libraries and Node:
# bump this tag together with "playwright" in package.json.
FROM mcr.microsoft.com/playwright:v1.65.1-noble

# tini as PID 1: reaps Chromium's orphaned helper processes and passes SIGTERM on to the server.
RUN apt-get update && apt-get install -y --no-install-recommends tini && rm -rf /var/lib/apt/lists/*

ENV NEXT_TELEMETRY_DISABLED=1
WORKDIR /app
RUN chown pwuser:pwuser /app
USER pwuser

COPY --chown=pwuser:pwuser package.json package-lock.json ./
RUN npm ci

COPY --chown=pwuser:pwuser . .
# Railway passes a service variable to the build only when it is declared here. The publishable key
# is inlined by next build (static pages and the proxy); every server key is read at runtime only.
ARG NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY
RUN npm run build

# next start listens on $PORT (Railway sets it) and runs the migrations at start-up (src/instrumentation.ts).
EXPOSE 3000
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node_modules/.bin/next", "start"]
