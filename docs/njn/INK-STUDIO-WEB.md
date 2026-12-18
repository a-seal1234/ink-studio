# Ink Studio — web side (GitHub Pages build)

A guide to the **web** build of Ink Studio that is published for testing and sharing.
The work is tracked in the hub board (`not-just-note-main/TASKS.md`) and the task
records under `docs/njn/tasks/` in this repo.

## What and where

| | |
|---|---|
| App | Ink Studio — a painting app, compiled to web/WASM |
| Our repo | [`a-seal1234/not-just-note-ink`](https://github.com/a-seal1234/not-just-note-ink) — **public** |
| Upstream | [`praisesora/inkstudio`](https://github.com/praisesora/inkstudio) — reference only; never push to it |
| Checkout | this repo, branch `main` |
| Live URL | <https://a-seal1234.github.io/not-just-note-ink/> |
| Why it exists | shared with testers to validate the web canvas on real devices (Xiaomi Pad 8, desktop) |

## Requirement: WebGPU

The web engine needs **WebGPU**. Where a browser has no WebGPU adapter the app shows an
unsupported-gate card instead of a blank canvas. On a desktop whose discrete GPU is fully
occupied by another workload, the `~/.local/bin/brave-amd` / `chromium-amd` wrappers
(AMD iGPU + Vulkan flags) are the workaround — details in `TASKS.md`.

## Build

Run from this repo's checkout:

```bash
npm run build:wasm:web        # wasm-pack builds crates/ink-wasm → src/wasm-pkg
INK_WEB_TARGET=1 INK_WEB_BASE=/not-just-note-ink/ npx vite build   # → dist/
```

`INK_WEB_BASE=/not-just-note-ink/` is required because GitHub Pages serves this repo
under the `/not-just-note-ink/` sub-path. For root hosting use plain `npm run build:web`
(no base).

## Deploy to GitHub Pages

The deploy is a manual publish action: run `.github/workflows/deploy-gh-pages.yml` via
**workflow_dispatch** on `main`. It builds the WASM engine + web app with
`INK_WEB_BASE=/not-just-note-ink/` and deploys `dist/` via the `github-pages`
environment (deployment branch policy: `main`). The site is live at
<https://a-seal1234.github.io/not-just-note-ink/> within a few minutes. The legacy
`gh-pages`-branch deploy and the landing-page `pages.yml` workflow were removed in the
2026-12-18 reorg.

## Alternative: Cloudflare Pages

`scripts/build-cloudflare.sh` produces `dist/` for a Cloudflare Pages project (build command
`bash scripts/build-cloudflare.sh`, output directory `dist`). It installs Rust + wasm-pack
itself because the Cloudflare build container ships neither. Expect a multi-minute first build.

## Notes

- The landing-page workflow (`pages.yml`) was deleted in the 2026-12-18 reorg; `site/`
  remains in the tree untouched. `deploy-gh-pages.yml` solely owns the Pages site.
- Recent web-side work (canvas routing fix, WebGPU gate, deploy, bake IPC envelope) is
  recorded in the hub board and `docs/njn/tasks/`.