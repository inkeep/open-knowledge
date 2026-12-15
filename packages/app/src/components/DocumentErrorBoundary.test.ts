import { describe, expect, test } from 'vitest';
import {
  DocumentNotFoundError,
  SyncCapacityError,
  SyncPageOpenError,
  SyncPageSizeError,
} from '@/editor/document-refusals';
import { MountAbortError } from '@/editor/mount-promise';
import {
  BridgeSetupError,
  PreSyncDisconnectError,
  ServerCapabilityMismatchError,
  SyncBrainOpenFailedError,
  SyncTimeoutError,
} from '@/editor/sync-promise';
import { renderedMessageText } from '@/test-utils/rendered-message.test-helper';
import { errorCopy, errorDocName, isServerReachError } from './DocumentErrorBoundary';

describe('errorCopy', () => {
  test('capacity refusals preserve the document name and do not suggest a server restart', () => {
    const error = new SyncCapacityError('docs/busy');
    expect(errorDocName(error)).toBe('docs/busy');
    expect(isServerReachError(error)).toBe(false);
    expect(errorCopy(error)).toEqual({
      title: 'Brain is at capacity',
      summary: 'The document will reopen automatically.',
    });
  });
  test('a page refused because the brain did not finish opening says so, keeps its name and offers no server restart', () => {
    const error = new SyncBrainOpenFailedError('later');
    expect(errorDocName(error)).toBe('later');
    expect(isServerReachError(error)).toBe(false);
    expect(errorCopy(error)).toEqual({
      title: "Couldn't open document",
      summary: "This brain couldn't finish opening, so this page can't be opened.",
    });
  });
  test('SyncTimeoutError → "Couldn\'t load document" + doc name in summary', () => {
    const copy = errorCopy(new SyncTimeoutError('docs/guide', 30_000, 'none'));
    expect(copy.title).toBe("Couldn't load document");
    expect(renderedMessageText(copy.summary)).toContain('docs/guide');
    expect(renderedMessageText(copy.summary)).not.toMatch(/\bsync/i);
  });

  test('PreSyncDisconnectError → "Connection dropped" + doc name in summary', () => {
    const copy = errorCopy(new PreSyncDisconnectError('notes/idea', 'none'));
    expect(copy.title).toBe('Connection dropped');
    expect(renderedMessageText(copy.summary)).toContain('notes/idea');
    expect(renderedMessageText(copy.summary)).not.toMatch(/\bsync/i);
  });

  test('DocumentNotFoundError → "Document not found" + doc name in summary', () => {
    const copy = errorCopy(new DocumentNotFoundError('missing.md'));
    expect(copy.title).toBe('Document not found');
    expect(renderedMessageText(copy.summary)).toContain('missing.md');
  });

  test('BridgeSetupError → "Couldn\'t open document" + doc name in summary', () => {
    const copy = errorCopy(new BridgeSetupError('docs/troubled', new Error('observer wiring')));
    expect(copy.title).toBe("Couldn't open document");
    expect(renderedMessageText(copy.summary)).toContain('docs/troubled');
  });

  test('ServerCapabilityMismatchError → "Server can\'t open documents" + restart hint', () => {
    const copy = errorCopy(new ServerCapabilityMismatchError('docs/lost', 'ws'));
    expect(copy.title).toBe("Server can't open documents");
    expect(renderedMessageText(copy.summary)).toMatch(/restart/i);
    expect(renderedMessageText(copy.summary)).not.toMatch(/\bsync/i);
  });

  test('unknown Error subclass → "Unknown error" + surfaced message', () => {
    const copy = errorCopy(new Error('wss handshake rejected'));
    expect(copy.title).toBe('Unknown error');
    expect(renderedMessageText(copy.summary)).toContain('wss handshake rejected');
  });

  test('Error without message → "Unknown error" + fallback summary', () => {
    const copy = errorCopy(new Error());
    expect(copy.title).toBe('Unknown error');
    expect(renderedMessageText(copy.summary)).toMatch(/unexpected/i);
  });

  test('non-Error thrown value → "Unknown error" + fallback summary', () => {
    const copy = errorCopy('just a string');
    expect(copy.title).toBe('Unknown error');
    expect(renderedMessageText(copy.summary)).toMatch(/unexpected/i);
  });

  test('null thrown → "Unknown error" + fallback summary', () => {
    const copy = errorCopy(null);
    expect(copy.title).toBe('Unknown error');
    expect(renderedMessageText(copy.summary)).toMatch(/unexpected/i);
  });

  test('a cloud page size refusal explains permanent size recovery', () => {
    expect(errorCopy(new SyncPageSizeError('large-page'))).toEqual({
      title: 'File too large to open',
      summary:
        'This cloud page exceeds the 512 KiB open limit. Ask an agent to split it into linked pages without losing content, or preserve the current content before restoring a smaller version.',
    });
  });

  test('a failed page open says the server could not open the page, not that access was refused', () => {
    expect(errorCopy(new SyncPageOpenError('unopenable-page'))).toEqual({
      title: "Couldn't open document",
      summary: "The server couldn't open this page.",
    });
  });

  test('MountAbortError → "Cancelled" + user-action framing + doc name', () => {
    const copy = errorCopy(new MountAbortError('docs/abc'));
    expect(copy.title).toBe('Cancelled');
    expect(renderedMessageText(copy.summary)).toContain('docs/abc');
    expect(renderedMessageText(copy.summary)).toMatch(/cancelled/i);
  });
});

describe('isServerReachError (gates the "Restart server" affordance)', () => {
  test('reach failures → true (a fresh server can recover them)', () => {
    expect(isServerReachError(new SyncTimeoutError('docs/timeout', 30_000, 'none'))).toBe(true);
    expect(isServerReachError(new PreSyncDisconnectError('docs/dropped', 'none'))).toBe(true);
  });

  test('non-reach errors → false (restart would not help)', () => {
    expect(isServerReachError(new DocumentNotFoundError('missing.md'))).toBe(false);
    expect(isServerReachError(new BridgeSetupError('docs/troubled', new Error('x')))).toBe(false);
    expect(isServerReachError(new ServerCapabilityMismatchError('docs/lost', 'ws'))).toBe(false);
    expect(isServerReachError(new MountAbortError('docs/abc'))).toBe(false);
    expect(isServerReachError(new Error('wss handshake rejected'))).toBe(false);
    expect(isServerReachError(null)).toBe(false);
  });
});

describe('errorDocName', () => {
  test('SyncTimeoutError → docName', () => {
    expect(errorDocName(new SyncTimeoutError('docs/timeout', 30_000, 'none'))).toBe('docs/timeout');
  });

  test('PreSyncDisconnectError → docName', () => {
    expect(errorDocName(new PreSyncDisconnectError('docs/dropped', 'none'))).toBe('docs/dropped');
  });

  test('DocumentNotFoundError → docName', () => {
    expect(errorDocName(new DocumentNotFoundError('docs/missing'))).toBe('docs/missing');
  });

  test('BridgeSetupError → docName', () => {
    expect(errorDocName(new BridgeSetupError('docs/bridge', new Error('observer')))).toBe(
      'docs/bridge',
    );
  });

  test('ServerCapabilityMismatchError → docName', () => {
    expect(errorDocName(new ServerCapabilityMismatchError('docs/caps', 'ws'))).toBe('docs/caps');
  });

  test('MountAbortError → docName', () => {
    expect(errorDocName(new MountAbortError('docs/abort'))).toBe('docs/abort');
  });

  test('untyped Error → null', () => {
    expect(errorDocName(new Error('plain'))).toBeNull();
  });

  test('non-Error value → null', () => {
    expect(errorDocName('string-thrown')).toBeNull();
    expect(errorDocName(null)).toBeNull();
  });
});
