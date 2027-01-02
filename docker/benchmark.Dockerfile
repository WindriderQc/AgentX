FROM node:24.21.0-slim@sha256:0e0ff40c39bc087845bfb27465a0df4ea419520094bc35842ff83dd8cbe6f9b6

ARG AGENTX_BUILD_REVISION=working-tree
ENV AGENTX_BUILD_REVISION=${AGENTX_BUILD_REVISION}

WORKDIR /app

RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates git bubblewrap \
  && rm -rf /var/lib/apt/lists/*

COPY benchmark/package*.json ./
RUN npm ci --omit=dev

COPY benchmark/ ./
COPY shared/ /shared/
COPY scripts/bounded-response.js /scripts/bounded-response.js

COPY core/views/layouts /core/views/layouts
COPY core/views/partials /core/views/partials
COPY core/public/favicon.svg /core/public/favicon.svg
COPY core/public/img/favicon.ico /core/public/img/favicon.ico
COPY core/public/img/apple-touch-icon.png /core/public/img/apple-touch-icon.png
RUN mkdir -p /core/public/dist
COPY core/src/frontend/shared-tokens.css /core/public/dist/shared-tokens.css
COPY core/src/frontend/shared-utils.js /core/public/dist/shared-utils.js
COPY core/public/css/local-fonts.css /core/public/css/local-fonts.css
COPY core/public/css/platform-chrome.css /core/public/css/platform-chrome.css
COPY core/public/css/product-shell.css /core/public/css/product-shell.css
COPY core/public/css/shortcuts-modal.css /core/public/css/shortcuts-modal.css
COPY core/public/js/product-navigation.js /core/public/js/product-navigation.js
COPY core/public/js/utils/polling-controller.js /core/public/js/utils/polling-controller.js
COPY core/public/js/utils/polling-controller-global.js /core/public/js/utils/polling-controller-global.js
COPY core/public/js/utils/shared.js /core/public/js/utils/shared.js
COPY core/public/js/utils/typed-confirmation.js /core/public/js/utils/typed-confirmation.js
COPY core/public/js/utils/shortcut-hints.js /core/public/js/utils/shortcut-hints.js
COPY core/public/js/utils/shortcuts-modal.js /core/public/js/utils/shortcuts-modal.js
COPY core/public/js/utils/toast.js /core/public/js/utils/toast.js

RUN mkdir -p /app/config-data \
  && ln -sf /app/config-data/benchmark.config.json /app/benchmark.config.json \
  && find scripts -type f \
    ! -name 'migrate-*.js' \
    ! -name 'cloud-lane-campaign.js' \
    ! -name 'collaboration-evaluation.js' \
    ! -name 'repo-coding-qualification.js' \
    ! -name 'hermes-native-smoke.js' \
    ! -name 'hermes-thinking-trial.js' \
    ! -name 'paired-thinking-campaign.js' \
    -delete \
  && node --check scripts/hermes-native-smoke.js \
  && node --check scripts/hermes-thinking-trial.js \
  && rm -rf tests coverage test-results .env .env.* .git

EXPOSE 3081

ENV NODE_ENV=production
ENV PORT=3081
ENV JUDGE_DEFAULTS_PATH=/app/config-data/judge-host-defaults.json

CMD ["node", "server.js"]
