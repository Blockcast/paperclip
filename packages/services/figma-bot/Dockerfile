# figma-bot: multi-identity Camoufox session for the Figma Designer.
#
# Inherits the entire Camoufox + Playwright + Xvfb + x11vnc toolchain from
# the sibling paperclip-webflow-bot image (packages/services/webflow-bot/).
# Bake once, reuse — Camoufox download is 250MB; we don't want every Python
# service redoing it.

# Whole reference, not a tag: docker-figma-bot.yml resolves the sibling image
# to <repo>@sha256:... (scripts/resolve-base-digest.sh) and passes it here, so
# this image records exactly which webflow-bot build it was layered on. `latest`
# moves on every webflow-bot push, which made it the most floating base in the
# repo (PEN-5927). Replaces the WEBFLOW_BOT_TAG knob, which had no other reader.
ARG WEBFLOW_BOT_IMAGE=harbor.blockcast.net/paperclip-webflow-bot/webflow-bot:latest
FROM ${WEBFLOW_BOT_IMAGE}

# Pull Ubuntu security updates into this image. The webflow-bot base is
# retired and seldom rebuilt, and nothing in it runs `apt-get upgrade`, so
# its jammy OS packages (gnupg, git, openssl, apt, libtiff5, libbrotli1, ...)
# keep Harbor findings that already have fixes upstream (BLO-54878).
# shortcut: BuildKit caches this layer, so it only refreshes when this text
# changes. Bump APT_REFRESH to pull newer jammy fixes; automate it if Harbor
# findings with a fixed version keep coming back.
ARG DEBIAN_FRONTEND=noninteractive
ARG APT_REFRESH=2026-12-27
RUN echo "apt refresh ${APT_REFRESH}" \
 && apt-get update -qq --error-on=any \
 && apt-get upgrade -y -qq --with-new-pkgs \
 && rm -rf /var/lib/apt/lists/*

# figma-bot is a Python service: nothing in its image or Deployment runs npm or
# npx (Playwright's Python driver ships its own node). npm is therefore pure
# attack surface, and every Harbor finding on it (bundled tar 7.5.22 -> 19 High
# fixed only in tar 8, pacote, sigstore, undici, ...) needs a new pin each time
# (BLO-55433, BLO-57448, BLO-61220). Delete it instead of re-pinning. The apt
# upgrade above re-ships the nodesource npm, so this must run after it. The
# `find` fails the build if any npm `tar` package is still on disk.
# Also drop webflow-bot's npm playwright@1.49.1 and the gstreamer "bad" plugins
# (CVE-2025-3887, no fix; only Playwright's WebKit loads them). dpkg --purge
# (not apt) fails the build if anything still depends on them.
RUN rm -rf /usr/lib/node_modules /usr/local/lib/node_modules \
           /usr/bin/npm /usr/bin/npx /usr/local/bin/npm /usr/local/bin/npx \
           /app/node_modules /app/package.json /app/package-lock.json \
 && dpkg --purge gstreamer1.0-plugins-bad libgstreamer-plugins-bad1.0-0 \
 && ! find / -xdev -path '*/node_modules/tar/package.json' -print | grep -q . \
 && node --version

# Copy the figma_bot package into the image. Build context is the
# paperclip monorepo root (see docker-figma-bot.yml); paths below are
# relative to that root.
COPY packages/services/figma-bot/pyproject.toml /app/figma-bot/
COPY packages/services/figma-bot/src /app/figma-bot/src

# Install as a package so `python3 -m figma_bot` is the canonical
# entrypoint. --no-deps because Camoufox + Playwright are already pinned
# in the base image; pyproject.toml lists them for tooling (mypy/ruff)
# but the runtime versions live in webflow-bot's Dockerfile.
#
# Notes:
#   * No `-e` (editable). The source is already copied into the image,
#     so editable mode buys nothing and would require the build backend
#     to implement PEP 660's `build_editable` hook.
#   * Upgrade pip+setuptools first. The playwright base image inherited
#     via webflow-bot still has Ubuntu jammy's setuptools 59.6 (which
#     predates PEP 621's `[project]` table), and pip's build-isolation
#     does not reliably upgrade when the system setuptools provides the
#     backend. Without the upgrade, this install silently produces an
#     `UNKNOWN-0.0.0` wheel with no package content.
RUN pip install --no-cache-dir --upgrade pip setuptools wheel \
 && pip install --no-cache-dir --no-deps /app/figma-bot

# The bot is launched by the wrapper command in the Deployment manifest
# (xvfb + x11vnc + websockify orchestration is a manifest concern, not
# an image concern). After BLO-6870 cutover the manifest's command
# collapses to: start Xvfb + VNC + `python3 -m figma_bot`.

LABEL org.opencontainers.image.title="paperclip-figma-bot" \
      org.opencontainers.image.description="Multi-identity Figma Designer automation pod (inherits webflow-bot toolchain)" \
      org.opencontainers.image.source="https://github.com/Blockcast/paperclip/tree/master/packages/services/figma-bot"
