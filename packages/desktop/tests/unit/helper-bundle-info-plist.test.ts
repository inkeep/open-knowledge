import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';

const __dirname = dirname(fileURLToPath(import.meta.url));
const desktopRoot = resolve(__dirname, '../..');
const helperPlistPath = resolve(desktopRoot, 'build/helper-bundle/Info.plist');

function hasBooleanTrueKey(content: string, key: string): boolean {
  const re = new RegExp(`<key>${key}</key>\\s*<true\\s*/>`);
  return re.test(content);
}

describe('helper-bundle Info.plist (detached-server Dock-leak regression guard)', () => {
  test('LSUIElement=true — suppresses the macOS Dock tile for the spawned helper', () => {
    const content = readFileSync(helperPlistPath, 'utf8');
    expect(hasBooleanTrueKey(content, 'LSUIElement')).toBe(true);
  });
});
