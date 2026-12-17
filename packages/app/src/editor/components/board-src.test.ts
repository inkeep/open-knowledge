import { describe, expect, test } from 'vitest';
import { boardPathFromSrc } from './board-src';

describe('boardPathFromSrc', () => {
  test('a source from the root names the board in the brain, whatever page shows it', () => {
    for (const page of [
      'ok-app://localhost/this-device/8f3c2a/',
      'ok-app://localhost/acme/handbook/',
      'https://cloud.example.com/acme/handbook/',
      'http://127.0.0.1:4310/',
      'file:///Users/x/app/index.html',
    ]) {
      expect(boardPathFromSrc('/boards/b.excalidraw', page)).toBe('boards/b.excalidraw');
    }
  });

  test('recovers the documentPath from same-origin srcs', () => {
    const page = 'http://localhost:5173/';
    expect(boardPathFromSrc('/tests/board.excalidraw', page)).toBe('tests/board.excalidraw');
    expect(boardPathFromSrc('http://localhost:5173/a/b.excalidraw', page)).toBe('a/b.excalidraw');
    expect(boardPathFromSrc('/sp%20ace/x.excalidraw', page)).toBe('sp ace/x.excalidraw');
    expect(boardPathFromSrc('/', page)).toBeNull();
  });

  test('rejects foreign origins and traversal instead of rewriting them', () => {
    for (const page of ['http://localhost:5173/', 'ok-app://localhost/this-device/8f3c2a/']) {
      expect(boardPathFromSrc('https://cdn.example.com/x.excalidraw', page)).toBeNull();
      expect(boardPathFromSrc('//cdn.example.com/x.excalidraw', page)).toBeNull();
      expect(boardPathFromSrc('/\\cdn.example.com/x.excalidraw', page)).toBeNull();
      expect(boardPathFromSrc('/%2e%2e%2f%2e%2e%2fetc/x.excalidraw', page)).toBeNull();
      expect(boardPathFromSrc('/a/%2e%2e/b.excalidraw', page)).toBe('b.excalidraw');
    }
  });

  test('only .excalidraw documentPaths are addressable', () => {
    expect(boardPathFromSrc('/notes/plain.md')).toBeNull();
    expect(boardPathFromSrc('/notes/plain')).toBeNull();
    expect(boardPathFromSrc('/__system__')).toBeNull();
  });

  test('rejects non-http(s)/file schemes and control characters outright', () => {
    expect(boardPathFromSrc('blob:http://localhost:5173/x.excalidraw')).toBeNull();
    expect(boardPathFromSrc('data:image/svg+xml,<svg/>')).toBeNull();
    expect(boardPathFromSrc('/a%00b.excalidraw')).toBeNull();
    expect(boardPathFromSrc('/a%0ab.excalidraw')).toBeNull();
  });

  test('handles a file: document base the way client-fetch does', () => {
    const fileBase = 'file:///Users/x/app/index.html';
    expect(boardPathFromSrc('https://cdn.example.com/x.excalidraw', fileBase)).toBeNull();
    expect(boardPathFromSrc('file:///etc/x.excalidraw', 'http://localhost:5173/')).toBeNull();
  });
});
