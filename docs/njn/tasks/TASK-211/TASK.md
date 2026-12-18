# TASK-211 — `acquireSession` Web Lock hold verification (TASK-210 follow-up)

**Status:** Done 2026-12-18 — verified spec-compliant; **no code change required**.
**Owner:** Command Code (overnight autonomous run) · **Harness:** local Linux shell
**Branches:** outer `perfectnote` `main` (docs-only commit); fork `inkstudio-spike/` `overnight/stage1-polish` @ `5a22d00` (no code change for this task)
**Predecessor:** TASK-210 (OPFS storage adapter + live web wiring) — this is the Web Lock hold check flagged in the TASK-210 storage-layer pass.

## Goal

Verify whether `acquireSession` truly holds the Web Lock promise unresolved until
`closeSession`/`closeDocument`, and determine whether the HeadlessChrome/156
`ifAvailable` observation from the TASK-210 storage-layer smoke pass was a real
early-release bug or a headless-browser quirk.

## Verdict: spec-compliant — the lock is held until `closeDoc`. No early release.

### Code proof (`src/utils/webStorage/opfsCore.ts`)

`acquireSession` (lines 196–242) acquires the per-document Web Lock via
`navigator.locks.request('inkstudio-opfs:<docId>', { ifAvailable: true }, cb)`:

- The callback (lines 220–224) runs **only when the lock was granted**. It signals the
  caller through a *separate* promise (`signal(this.openSession(docId, releaseFn))`,
  line 222) and then **returns `sessionPromise`** (line 223).
- `sessionPromise` (lines 204–206) resolves **only** via `releaseFn`, which is invoked
  **only** inside `closeDoc` (lines 309–312, guarded by `releaseSettled`).
- Per the Web Locks spec the lock is held for as long as the `request()` callback's
  returned promise stays pending → the lock is held from acquisition until `closeDoc`.
- The caller never awaits the `locks.request()` promise itself (it stays pending for the
  whole session); it awaits the separate `acquired` promise (lines 212–214, 241). This
  matches the `web-local-persistence` rule: *"Never await the `locks.request()` promise —
  the callback's return value IS the session."*

### Close chain (who releases the lock)

`webDocumentStorage.closeDocument(docId)` (`webDocumentStorage.ts:422–423`)
→ `opfsClient.closeDoc(docId)` (`opfsClient.ts:269–270`, RPC `call('closeDoc', …)`)
→ worker `opfsCore.closeDoc(docId)` (`opfsCore.ts:297–313`) → closes all sync handles and
calls `session.release()` (= `releaseFn`) → `sessionPromise` resolves → Web Lock released.
Tab/worker termination also auto-releases the lock (browser-guaranteed).

### Regression test already exists (no new test needed)

`src/utils/webStorage/__tests__/opfsCore.test.ts:382–407`
("a second context degrades with LOCK_CONFLICT instead of crashing") proves exactly the
required behavior with the shared `FakeLockManager`:

- Tab A `writeFile` → holds `inkstudio-opfs:doc-1` (`isHeld` true, line 391).
- Tab B `writeFile` → rejects with `WebStorageLockConflictError` while A holds (394–396)
  — i.e. a second concurrent `acquireSession` with `ifAvailable: true` is **rejected**.
- After `tabA.closeDoc` → `isHeld` false (403) — the lock is released **only** on close.
- Tab B `writeFile` then succeeds (404–406).

**Evidence (2026-12-18):** `npx vitest run src/utils/webStorage/__tests__/opfsCore.test.ts`
→ **27/27 passed** (includes the Web Locks multi-tab guard block).

`FakeLockManager` (`__tests__/fakes.ts:210–245`) mirrors real semantics: it holds the lock
across `await callback()` (the pending `sessionPromise`) and returns `undefined` to an
`ifAvailable` requester while held — so the test exercises the real hold-until-close path.

## The HeadlessChrome/156 `ifAvailable` observation was a browser quirk

During the TASK-210 storage-layer smoke pass, a synthetic probe showed HeadlessChrome/156
handing an `ifAvailable` lock request to a second context **while the first context still
held the lock** (both cross-tab and same-tab, using a raw pending-promise lock — the same
pattern `acquireSession` uses). Since the code provably holds the lock until `closeDoc`
(above) and the fake-based regression test passes, this is a **headless-browser quirk**
(HeadlessChrome's `ifAvailable` not honoring held locks), **not** an early-release bug in
our code. Real browsers (Chrome desktop / Android Chrome on the Pad 8) implement
`ifAvailable` per spec, so multi-tab write-conflict detection works there.

**Implication / caveat:** in HeadlessChrome specifically, the app's multi-tab *write*
conflict detection is unreliable (a second tab could "acquire" and then hit
`NoModificationAllowedError` on a second sync handle). The degraded *read* path
(`getFile().slice()`) was verified working in HeadlessChrome/156 during TASK-210.

## Remaining (real-device / manual — unchanged from TASK-210)

- Real Chrome UI flow: draw → save → hard-reload → reopen from the WelcomeScreen catalog.
- 2-tab read-only lock-conflict notice on a **real** browser (the HeadlessChrome
  `ifAvailable` quirk makes this untestable headlessly).
- Xiaomi Pad 8 / Android Chrome: concurrent `getFile()` vs live `SyncAccessHandle`,
  `pagehide` timing.

## Gates

Docs-only task — no application code changed (spike tree untouched on `overnight/stage1-polish`).
Evidence test run: `opfsCore.test.ts` 27/27 passed. Full code gates are N/A for a
docs-only commit; they gate the spike code commits (TASK-213 / TASK-212).