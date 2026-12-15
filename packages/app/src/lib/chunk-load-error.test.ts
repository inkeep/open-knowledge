import { describe, expect, test } from 'vitest';
import { isChunkLoadError, isChunkLoadMessage } from '@/lib/chunk-load-error';

describe('isChunkLoadError', () => {
  test.each([
    [
      'Chromium stale build',
      'Failed to fetch dynamically imported module: https://app.openknowledge.com/assets/TimelineDiffPane-BrwZkGdG.js',
    ],
    [
      'Firefox stale build',
      'error loading dynamically imported module: https://app.openknowledge.com/assets/GraphPanel-D56T3XSM.js',
    ],
    ['WebKit 404 or dead port', 'Importing a module script failed.'],
    ['WebKit SPA fallback', "'text/html' is not a valid JavaScript MIME type."],
    ['Vite CSS preload', 'Unable to preload CSS for /assets/TimelineDiffPane-BrwZkGdG.css'],
  ])('classifies the %s shape as a failed chunk load', (_shape, message) => {
    expect(isChunkLoadError(new TypeError(message))).toBe(true);
  });

  test('an ordinary render crash is not a failed chunk load', () => {
    expect(
      isChunkLoadError(new TypeError("Cannot read properties of undefined (reading 'rows')")),
    ).toBe(false);
  });

  test('a bare fetch() network failure is not a failed chunk load', () => {
    expect(isChunkLoadError(new TypeError('Failed to fetch'))).toBe(false);
  });

  test('a thrown non-Error value is not a failed chunk load, even when it spells a chunk message', () => {
    expect(isChunkLoadError('Importing a module script failed.')).toBe(false);
  });
});

describe('isChunkLoadMessage', () => {
  test('classifies a chunk-load message that reached the caller as a plain string', () => {
    expect(
      isChunkLoadMessage(
        'Failed to fetch dynamically imported module: https://app.openknowledge.com/assets/flowDiagram-v2-DxQ1hR8a.js',
      ),
    ).toBe(true);
  });

  test('a Mermaid syntax error string is not a failed chunk load', () => {
    expect(isChunkLoadMessage("Parse error on line 2: Expecting 'SEMI', got 'EOF'")).toBe(false);
  });
});
