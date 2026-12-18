# TASK-193 — Spike: InkStudio as tablet base (Android host feasibility)

**Board:** [Central task board](../../../TASKS.md) is the only workflow-status source.
**Owner / harness:** Command Code / local Linux shell; evaluation spike. Owner recorded as
"Command Code" (the harness; this session is Command Code, not Codex). No sub-agents.
**Repository / branch:** Outer `/media/DATA/project/perfectnote`, `main`. The `krita/` checkout
(`pen-pdf`) stays read-only; preserve its existing dirty state. InkStudio is cloned to a spike
workspace outside the product repos first (`/media/DATA/project/perfectnote/inkstudio-spike/`),
nothing is vendored into the product tree until a later claim decides it.
**Risk:** High Risk (feasibility spike on a GPL-3.0 upstream, Android host unknown).

## Why

The user judges that upstream InkStudio (`praisesora/inkstudio`, Tauri 2 + React frontend,
Rust `ink-engine` on wgpu) is far ahead of our hand-written `rust-painting` in visible brush
feel and UI, and wants to try running it on the Xiaomi Pad 8 tablet. The user accepts large
work volume, is not optimizing for maintainability, and considers adopting the whole app
(fork) over cherry-picking the engine. The user wants evidence on the tablet, not more
desktop-only analysis.

## Facts established before the spike (2026-12-13)

- Upstream is a Windows-first GPL-3.0 painting app (v2.1.0): React/TS frontend in `src/`,
  Tauri host in `src-tauri/`, decoupled Rust engine in `crates/ink-engine/` (wgpu 30,
  accepts raw surface targets: DirectComposition on Windows, Wayland on Linux).
- Upstream `main` already carries a Linux port: Vulkan backend, Wayland presenter/host,
  `linux_input`, and a `linux-bundle.yml` workflow building `.deb/.rpm/.AppImage`. The
  published v2.1.0 release still contains Windows assets only.
- No PDF/notebook code exists upstream; no Android target code exists upstream.
- Our assets: Krita fork (`pen-pdf`, 155 patches exported in `patches/krita/`) running on
  Xiaomi Pad 8 with PenEngine integration and a pdfio notebook plugin; `rust-painting`
  (egui/wgpu) with `.pnote` transactional storage. Neither is modified by this spike.

## Scope

1. Clone upstream InkStudio into the spike workspace at a recorded commit; do not modify
   the upstream remote or any `krita/` file.
2. Test whether `ink-engine` compiles for `aarch64-linux-android`. Fix only small,
   spike-local portability blockers in the spike copy; record every such change.
3. Bring up the thinnest Android host that can present the engine: prefer Tauri's own
   Android support (`tauri android`) with the engine surface embedded; if the WebView
   compositing path blocks us, fall back to a minimal native (Kotlin + `ANativeWindow`
   Vulkan) shell and record why.
4. Install and launch on the connected Xiaomi Pad 8 (`yupei`, Wi-Fi ADB). Report whether
   a canvas + stylus stroke works, with screenshots/evidence.
5. Stylus/PenEngine: first plain Android stylus (pressure/tilt/history). Xiaomi PenEngine
   (barrel rotation, gesture buttons) is assessed from our Krita/Kotlin knowledge but only
   wired if time remains inside this spike; absence is recorded, not silently skipped.
6. Judge honestly what the spike proves about tablet gaps: PDF notebook (absent upstream,
   must be built), pad UI layout (upstream UI targets desktop windows), file/SAF and
   lifecycle handling.

## Acceptance criteria

1. Recorded upstream commit hash and a clean statement of spike-local modifications
   (diff summary against upstream).
2. Android cross-compile result for `ink-engine` (pass, or exact blocking errors).
3. On-device result on the Xiaomi Pad 8: install/launch outcome, canvas visible or not,
   stylus stroke works or not — with screenshot evidence where the app can run.
4. A clear go/no-go recommendation: fork whole app vs keep Krita/`rust-painting` tracks,
   including the remaining tablet work list (Android host, pen, PDF notebook, pad layout).
5. `krita/` and the outer product tree unchanged by the spike except `TASKS.md` and this
   task's records (verified by git status before/after).

## Write scope

`TASKS.md`, `docs/tasks/TASK-193/**`, and the spike workspace `inkstudio-spike/` (separate
clone, not part of the perfectnote product tree until a follow-up claim says otherwise).
No writes to `krita/` or to the upstream GitHub repository.

## Claim and planning

Claimed by Command Code on 2026-12-13. Outer base is `main` at `f93be5e` with pre-existing
local changes preserved (untouched). No overlapping writer on this scope. Environment
already confirmed: Xiaomi Pad 8 reachable via Wi-Fi ADB (`192.168.51.161:5555`,
`product:yupei_global model:25097RP43G`), Android SDK at `~/toolchain/android-sdk`
(platforms android-35/36, build-tools 35/36, NDK `27.3.13750724`), JDK 17, Node 26.
Missing at claim time: Rust Android target and `ANDROID_HOME` env var in this shell.
