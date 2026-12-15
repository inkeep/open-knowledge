import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import { createVariantPostInstall, createVariantPostRemove } from './desktop-variant-config.ts';

const desktopRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function crlfTemplate(relativePath: string): string {
  return readFileSync(resolve(desktopRoot, relativePath), 'utf8').replace(/\r?\n/g, '\r\n');
}

describe('Linux package scripts from a CRLF checkout', () => {
  test('the Beta transforms rename the command links and keep the CRLF line endings', () => {
    const postInstall = createVariantPostInstall(crlfTemplate('build/deb-postinst.sh'), 'beta');
    const postRemove = createVariantPostRemove(crlfTemplate('build/deb-postrm.sh'), 'beta');

    expect(postInstall).toContain('install_cli_link "$OK_WRAPPER" /usr/bin/openknowledge-beta\r\n');
    expect(postInstall).toContain(
      'for RETIRED_LINK in /usr/bin/ok-beta /usr/bin/open-knowledge-beta; do\r\n',
    );
    expect(postRemove).toContain('CLI_LINK=/usr/bin/openknowledge-beta\r\n');
  });

  test('the stable transforms return the CRLF templates unchanged', () => {
    const postInstall = crlfTemplate('build/deb-postinst.sh');
    const postRemove = crlfTemplate('build/deb-postrm.sh');

    expect(createVariantPostInstall(postInstall, 'stable')).toBe(postInstall);
    expect(createVariantPostRemove(postRemove, 'stable')).toBe(postRemove);
  });
});
