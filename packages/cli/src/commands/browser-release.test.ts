import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { shellSingleQuote } from '@inkeep/openknowledge-core/handoff';
import { expect, test } from 'vitest';

const LAUNCHER = fileURLToPath(new URL('./browser.ts', import.meta.url));

test.skipIf(process.platform === 'win32')(
  'a process that releases its sign-in launch exits while the browser opener is still running',
  { timeout: 60_000 },
  async ({ onTestFinished }) => {
    const root = mkdtempSync(join(tmpdir(), 'ok-cloud-opener-'));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    const bin = join(root, 'bin');
    const opened = join(root, 'opened');
    const openers = new Set<Socket>();
    const lifetime = createServer((socket) => {
      openers.add(socket);
      socket.once('close', () => openers.delete(socket));
      socket.write('r');
    });
    onTestFinished(async () => {
      const closed = lifetime[Symbol.asyncDispose]();
      for (const socket of openers) socket.end();
      await closed;
    });
    await once(lifetime.listen(0, '127.0.0.1'), 'listening');
    const address = lifetime.address();
    assert(address !== null && typeof address === 'object');

    mkdirSync(bin);
    const openerScript = join(root, 'opener.mjs');
    writeFileSync(
      openerScript,
      `
        import { renameSync, rmSync, writeFileSync } from 'node:fs';
        import { connect } from 'node:net';
        const removeFixture = () => rmSync(${JSON.stringify(root)}, { recursive: true, force: true });
        const owner = connect({ port: ${address.port}, host: '127.0.0.1', allowHalfOpen: true });
        owner.once('error', (error) => {
          removeFixture();
          throw error;
        });
        owner.once('data', () => {
          writeFileSync(${JSON.stringify(`${opened}.pending`)}, process.argv[2]);
          renameSync(${JSON.stringify(`${opened}.pending`)}, ${JSON.stringify(opened)});
          owner.once('data', () => owner.write('alive'));
        });
        owner.once('end', () => {
          removeFixture();
          owner.end();
        });
      `,
    );
    const opener = `#!/bin/sh\nexec ${shellSingleQuote(process.execPath)} ${shellSingleQuote(openerScript)} "$@"\n`;
    for (const name of ['open', 'xdg-open']) {
      writeFileSync(join(bin, name), opener);
      chmodSync(join(bin, name), 0o755);
    }
    const url = 'https://cloud.example/authorize?client_id=cli&state=abc';
    const script = `
      import { existsSync, rmSync } from 'node:fs';
      import { launchCloudLoginUrl } from ${JSON.stringify(LAUNCHER)};
      process.stdin.once('end', () => {
        rmSync(${JSON.stringify(root)}, { recursive: true, force: true });
        process.exit(1);
      });
      process.stdin.resume().unref();
      const release = launchCloudLoginUrl(${JSON.stringify(url)}, () => {});
      const poll = setInterval(() => {
        if (!existsSync(${JSON.stringify(opened)})) return;
        clearInterval(poll);
        release();
      }, 20);
    `;

    await promisify(execFile)(
      process.execPath,
      ['--import', 'tsx', '--conditions=development', '--input-type=module', '-e', script],
      {
        env: { ...process.env, PATH: bin },
        timeout: 45_000,
      },
    );

    expect(openers.size).toBe(1);
    expect(readFileSync(opened, 'utf8')).toBe(url);
    for (const openerSocket of openers) {
      const response = text(openerSocket);
      openerSocket.end('p');
      expect(await response).toBe('alive');
    }
  },
);
