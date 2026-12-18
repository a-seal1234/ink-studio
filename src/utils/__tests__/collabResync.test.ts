import { describe, expect, it } from 'vitest';
import { resolveCollabDocumentId, shouldHostAnswerDocSyncRequest } from '../collabResync';

describe('resolveCollabDocumentId (SYNC-2)', () => {
  it('reuses an existing collab document on reconnect', () => {
    expect(resolveCollabDocumentId(true, 'doc-collab-123', 999)).toBe('doc-collab-123');
  });

  it('mints a new id on first join', () => {
    expect(resolveCollabDocumentId(false, 'doc-collab-123', 999)).toBe('doc-collab-999');
  });

  it('does not reuse a non-collab document even on reconnect', () => {
    expect(resolveCollabDocumentId(true, 'doc-local-1', 999)).toBe('doc-collab-999');
    expect(resolveCollabDocumentId(true, null, 999)).toBe('doc-collab-999');
  });
});

describe('shouldHostAnswerDocSyncRequest (SYNC-3)', () => {
  const canIncrementalCatchUp = (seq: number) => seq >= 100; // op-log window

  it('answers full (no sinceSeq) requests from a guest', () => {
    expect(
      shouldHostAnswerDocSyncRequest({
        isHost: true,
        requesterId: 'p1',
        canIncrementalCatchUp,
      })
    ).toBe(true);
  });

  it('leaves in-window incremental requests to the hub', () => {
    expect(
      shouldHostAnswerDocSyncRequest({
        isHost: true,
        requesterId: 'p1',
        sinceSeq: 150,
        canIncrementalCatchUp,
      })
    ).toBe(false);
  });

  it('answers incremental requests the hub can no longer replay', () => {
    expect(
      shouldHostAnswerDocSyncRequest({
        isHost: true,
        requesterId: 'p1',
        sinceSeq: 50,
        canIncrementalCatchUp,
      })
    ).toBe(true);
  });

  it('ignores non-host or anonymous requests', () => {
    expect(
      shouldHostAnswerDocSyncRequest({
        isHost: false,
        requesterId: 'p1',
        canIncrementalCatchUp,
      })
    ).toBe(false);
    expect(
      shouldHostAnswerDocSyncRequest({
        isHost: true,
        requesterId: null,
        canIncrementalCatchUp,
      })
    ).toBe(false);
  });
});
