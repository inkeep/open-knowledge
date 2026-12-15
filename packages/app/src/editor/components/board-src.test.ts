import { describe, expect, test } from 'vitest';
import { boardDocNameFromSrc } from './board-src';

describe('boardDocNameFromSrc', () => {
  test('a source from the root names the board in the brain, whatever page shows it', () => {
    for (const page of [
      'ok-app://localhost/this-device/8f3c2a/',
      'ok-app://localhost/acme/handbook/',
      'https://cloud.example.com/acme/handbook/',
      'http://127.0.0.1:4310/',
      'file:///Users/x/app/index.html',
    ]) {
      expect(boardDocNameFromSrc('/boards/b.excalidraw', page)).toBe('boards/b.excalidraw');
    }
  });

  test('recovers the docName from same-origin srcs', () => {
    const page = 'http://localhost:5173/';
    expect(boardDocNameFromSrc('/tests/board.excalidraw', page)).toBe('tests/board.excalidraw');
    expect(boardDocNameFromSrc('http://localhost:5173/a/b.excalidraw', page)).toBe(
      'a/b.excalidraw',
    );
    expect(boardDocNameFromSrc('/sp%20ace/x.excalidraw', page)).toBe('sp ace/x.excalidraw');
    expect(boardDocNameFromSrc('/', page)).toBeNull();
  });

  test('rejects foreign origins and traversal instead of rewriting them', () => {
    for (const page of ['http://localhost:5173/', 'ok-app://localhost/this-device/8f3c2a/']) {
      expect(boardDocNameFromSrc('https://cdn.example.com/x.excalidraw', page)).toBeNull();
      expect(boardDocNameFromSrc('//cdn.example.com/x.excalidraw', page)).toBeNull();
      expect(boardDocNameFromSrc('/\\cdn.example.com/x.excalidraw', page)).toBeNull();
      expect(boardDocNameFromSrc('/%2e%2e%2f%2e%2e%2fetc/x.excalidraw', page)).toBeNull();
      expect(boardDocNameFromSrc('/a/%2e%2e/b.excalidraw', page)).toBe('b.excalidraw');
    }
  });

  test('only .excalidraw docNames are addressable', () => {
    expect(boardDocNameFromSrc('/notes/plain.md')).toBeNull();
    expect(boardDocNameFromSrc('/notes/plain')).toBeNull();
    expect(boardDocNameFromSrc('/__system__')).toBeNull();
  });

  test('rejects non-http(s)/file schemes and control characters outright', () => {
    expect(boardDocNameFromSrc('blob:http://localhost:5173/x.excalidraw')).toBeNull();
    expect(boardDocNameFromSrc('data:image/svg+xml,<svg/>')).toBeNull();
    expect(boardDocNameFromSrc('/a%00b.excalidraw')).toBeNull();
    expect(boardDocNameFromSrc('/a%0ab.excalidraw')).toBeNull();
  });

  test('handles a file: document base the way client-fetch does', () => {
    const fileBase = 'file:///Users/x/app/index.html';
    expect(boardDocNameFromSrc('https://cdn.example.com/x.excalidraw', fileBase)).toBeNull();
    expect(boardDocNameFromSrc('file:///etc/x.excalidraw', 'http://localhost:5173/')).toBeNull();
  });
});
