#!/usr/bin/env bash
#
# Cloudflare Pages build script for Ink Studio Web.
#
# The Cloudflare Pages build container ships Node.js but NOT the Rust toolchain
# or wasm-pack, which the web engine build needs (crates/ink-wasm → wasm). This
# script installs them (idempotently — skipped when already present), installs
# Node deps, and produces the static site in dist/.
#
# Cloudflare Pages project settings:
#   Build command:          bash scripts/build-cloudflare.sh
#   Build output directory: dist
#   (No extra env vars required. INK_WEB_BASE defaults to "/" — set it only for
#    sub-path hosting.)
#
# NOTE: the first build compiles the whole ink-engine crate to WebAssembly in
# release mode, which takes several minutes. Subsequent builds are faster only
# if CF caches the cargo registry/target (it does not by default), so expect a
# multi-minute build per deploy. For faster/more reliable deploys, either commit
# the prebuilt src/wasm-pkg (and use `npm ci && INK_WEB_TARGET=1 npx vite build`
# as the build command) or build the wasm in GitHub Actions and upload dist/.
set -euo pipefail

# 1. Rust toolchain + wasm32 target (only if rustup is missing).
if ! command -v rustup >/dev/null 2>&1; then
  echo "[cf-build] installing Rust toolchain + wasm32 target…"
  curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs \
    | sh -s -- -y --default-toolchain stable --target wasm32-unknown-unknown
fi
# shellcheck disable=SC1091
export PATH="$HOME/.cargo/bin:$PATH"
rustup target add wasm32-unknown-unknown >/dev/null 2>&1 || true

# 2. wasm-pack (prebuilt installer — fast, no cargo compile).
if ! command -v wasm-pack >/dev/null 2>&1; then
  echo "[cf-build] installing wasm-pack…"
  curl -sSf https://rustwasm.github.io/wasm-pack/installer/init.sh | sh -s -- -f
fi

# 3. Node dependencies + web build (wasm-pack → src/wasm-pkg, then vite → dist/).
echo "[cf-build] npm ci…"
npm ci
echo "[cf-build] building web app…"
npm run build:web

echo "[cf-build] done — static site in dist/"