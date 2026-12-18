/**
 * Pure decisions for collab re-sync (SYNC-2 / SYNC-3).
 *
 * Kept dependency-free so the reconnect/resync policy is unit-testable without
 * standing up the multiplayer service or a native engine.
 */

/**
 * Document id a remote snapshot is synced into.
 *
 * A reconnect (or a host-requested resync) reuses the existing collab document
 * so the engine replaces it in place instead of leaking the previous document;
 * anything else mints a new id. `now` is injectable for deterministic tests.
 */
export function resolveCollabDocumentId(
  isReconnect: boolean,
  existingActiveDocId: string | null | undefined,
  now: number = Date.now()
): string {
  return isReconnect && existingActiveDocId && existingActiveDocId.startsWith('doc-collab-')
    ? existingActiveDocId
    : `doc-collab-${now}`;
}

/**
 * Whether the host must answer a DOC_SYNC_REQUEST with a full snapshot.
 *
 * The WebRTC hub serves in-window incremental requests itself and forwards the
 * message to the host app only when it did not (out-of-window or a full
 * no-sinceSeq audit request), so the host answers exactly those instead of
 * dropping them.
 */
export function shouldHostAnswerDocSyncRequest(opts: {
  isHost: boolean;
  requesterId: string | null;
  sinceSeq?: number;
  canIncrementalCatchUp: (sinceSeq: number) => boolean;
}): boolean {
  if (!opts.isHost || !opts.requesterId) return false;
  if (typeof opts.sinceSeq === 'number' && opts.canIncrementalCatchUp(opts.sinceSeq)) {
    return false;
  }
  return true;
}
