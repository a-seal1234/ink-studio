# Ink Studio — web side (GitHub Pages build)

A guide to the **web** build of Ink Studio that is published for testing and sharing.
The work is tracked under TASK-208 (web canvas / WASM transport bridge) in
[`TASKS.md`](../TASKS.md).

## What and where

| | |
|---|---|
| App | Ink Studio — a painting app, compiled to web/WASM |
| Our repo | [`a-seal1234/ink-studio`](https://github.com/a-seal1234/ink-studio) — **public** |
| Upstream | [`praisesora/inkstudio`](https://github.com/praisesora/inkstudio) — reference only; never push to it |
| Checkout | `inkstudio-spike/` (nested in this repo), branch `wasm-spike` |
| Live URL | <https://a-seal1234.github.io/ink-studio/> |
| Why it exists | shared with testers to validate the web canvas on real devices (Xiaomi Pad 8, desktop) |

## Requirement: WebGPU

The web engine needs **WebGPU**. Where a browser has no WebGPU adapter the app shows an
unsupported-gate card instead of a blank canvas. On a desktop whose discrete GPU is fully
occupied by another workload, the `~/.local/bin/brave-amd` / `chromium-amd` wrappers
(AMD iGPU + Vulkan flags) are the workaround — details in `TASKS.md`.

## Build

Run from the `inkstudio-spike/` checkout:

```bash
npm run build:wasm:web        # wasm-pack builds crates/ink-wasm → src/wasm-pkg
INK_WEB_TARGET=1 INK_WEB_BASE=/ink-studio/ npx vite build   # → dist/
```

`INK_WEB_BASE=/ink-studio/` is required because GitHub Pages serves this repo under the
`/ink-studio/` sub-path. For root hosting use plain `npm run build:web` (no base).

## Deploy to GitHub Pages

The site is served from the repository's **`gh-pages`** branch. Publish the built `dist/`
there:

```bash
cd inkstudio-spike
npm run build:wasm:web
INK_WEB_TARGET=1 INK_WEB_BASE=/ink-studio/ npx vite build

D=/tmp/ink-studio-ghpages
rm -rf "$D" && mkdir -p "$D"
cp -r dist/. "$D"/
touch "$D/.nojekyll"
cd "$D"
git init -b gh-pages
git remote add origin https://github.com/a-seal1234/ink-studio.git
git add -A
git commit -m "deploy: web build — <what changed>"
git push -f origin gh-pages
```

GitHub Pages picks it up at <https://a-seal1234.github.io/ink-studio/> within about a minute.

## Alternative: Cloudflare Pages

`scripts/build-cloudflare.sh` produces `dist/` for a Cloudflare Pages project (build command
`bash scripts/build-cloudflare.sh`, output directory `dist`). It installs Rust + wasm-pack
itself because the Cloudflare build container ships neither. Expect a multi-minute first build.

## Notes

- `.github/workflows/pages.yml` in the repo deploys the **landing page** (`site/`), not the web
  app — the two are separate.
- Recent web-side work (canvas routing fix, WebGPU gate, deploy) is recorded in `TASKS.md`.