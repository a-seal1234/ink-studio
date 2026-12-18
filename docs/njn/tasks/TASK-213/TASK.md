# TASK-213 — Clipboard Permission Audit & Minimal Fix

**Status:** Done 2026-12-18 — unsolicited clipboard prompt eliminated; regression test added.
**Owner:** Command Code (overnight autonomous run) · **Harness:** local Linux shell
**Branches:** fork `inkstudio-spike/` `overnight/stage1-polish` @ `884bf61` (code); outer `perfectnote` `main` (this record)
**Predecessor:** Stage 1 Foundation Polish — see [ROADMAP](../../ROADMAP.md).

## Audit — every clipboard API call site

### Reads (the only calls that can trigger a permission prompt)

| Site (pre-fix) | Trigger | Unsolicited? |
|---|---|---|
| `useMultiplayer.ts:2187` `clipboard.readText()` | **`window.focus` listener** (`:2200`) — every focus, no user gesture | **YES — the culprit** |
| `SubViewPanel.tsx:913` `clipboard.read()` | Button `onClick` (`:1696`) — user gesture | No (user-initiated) |
| `useLayerClipboard.ts:458` `clipboard.read()` | "Paste" button via `onPasteSelection` → `DocumentLifecycleManager.tsx:683` — user gesture | No (user-initiated) |

### Writes (`clipboard.writeText`) — no prompt
Many sites (WebLandingModal, AboutModal, HostModal, ColorSlider/History/Sets, SphereColorPicker, AppearanceStudioDrawer, status banners, `main.tsx`, useMultiplayer). `clipboard-write` is auto-granted on user gesture → no prompt. Not a concern.

### Other checks (all clean)
- **No** `permissions.query` / `permissions.request` / `clipboard-read` / `clipboard-write` permission calls anywhere in `src/`.
- **No** clipboard read on `keydown`, mount, menu-open, or `setInterval` polling (grep clean).
- A native `paste` event listener already exists (`SubViewPanel.tsx:937-961`) using `e.clipboardData` — no prompt. This is the recommended pattern.

## Fix (minimal)

Removed the focus-triggered "smart clipboard invitation detection" `useEffect` in `useMultiplayer.ts` (pre-fix `:2180-2202`). It called `navigator.clipboard.readText()` on **every** `window.focus` event with no user gesture:
- **Desktop Chrome:** `clipboard.read()`/`readText()` requires the `clipboard-read` permission; a `focus` event is not a sufficient user activation → an unsolicited permission prompt / infobar on every focus.
- **Android / mobile:** clipboard reads are restricted/blocked outside a user gesture → the read fails or prompts; the feature is unreliable there anyway.

Invite detection now relies solely on the **URL query-parameter path** (`setWebLandingInvite` — "Check URL query parameters on initial page load"), which needs no clipboard access. A guard comment replaces the removed block so the anti-pattern is not re-added.

**Copy/paste is unaffected:** layer/image paste is driven by buttons + the native `paste` event (`SubViewPanel` listener uses `e.clipboardData`). The remaining `clipboard.read()` sites are explicit user-gesture button triggers (a deliberate paste action) and were left as-is.

## Regression test

`src/utils/__tests__/multiplayerReconnectAndRoles.test.tsx` — new describe **"useMultiplayer clipboard invite detection (TASK-213)"**:
- Stubs `navigator.clipboard.readText` with a spy, renders `useMultiplayer`, dispatches `window.focus` ×3, asserts the spy was **not** called and `clipboardInvite` stays `null`.
- **Verified meaningful:** temporarily re-adding a focus clipboard read makes it FAIL ("Number of calls: 3"); restoring the fix makes it pass. (Temp probe reverted; tree clean.)

## Gates (all green, 2026-12-18)
- `tsc --noEmit`: 0 errors
- `vitest run`: 131 files / **997** tests passed (996 baseline + 1 new)
- `cargo test -p ink-wasm`: 6/6
- `INK_WEB_TARGET=1 vite build`: green

## Follow-ups (not done — outside "minimal fix" scope)
- The `clipboardInvite` state + its `ModalHost` invite UI are now effectively inert (the removed focus path was the only setter of a non-null value). Options: remove the dead UI, or re-add clipboard invite detection behind an explicit user gesture (a "Paste invite" button) or a native `paste` event — never a focus/mount/polling/keydown listener.
- Optional hardening: the two user-gesture `clipboard.read()` button sites could pre-check `permissions.query({ name: 'clipboard-read' })` to avoid a first-use prompt; they are deliberate user actions, so left unchanged.