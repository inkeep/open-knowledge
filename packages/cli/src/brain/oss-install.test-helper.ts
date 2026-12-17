import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { compile } from '@inkeep/openknowledge-core/desktop-build';
import { onTestFinished, vi } from 'vitest';

export function ossInstall(embeddedOrigin?: string) {
  const home = mkdtempSync(join(tmpdir(), 'oss-cli-'));
  const previous = process.argv;
  onTestFinished(() => {
    process.argv = previous;
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });
  const resources = join(home, 'resources');
  const entry = join(resources, 'cli', 'project', 'openknowledge.mjs');
  mkdirSync(dirname(entry), { recursive: true });
  const build = compile('self', {
    command: 'build',
    purpose: 'local',
    buildId: 'c'.repeat(64),
    sourceVersion: '0.0.0-unknown',
    embeddedOrigin,
  });
  if (build.kind !== 'checked') throw new Error(build.message);
  writeFileSync(join(resources, 'app.asar'), 'app');
  writeFileSync(join(resources, 'desktop-build.json'), build.bytes);
  process.argv = [process.execPath, entry];
  vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'oss');
  vi.stubEnv('OK_CLOUD_ORIGIN', embeddedOrigin);
  vi.stubEnv('OK_DESKTOP_HOST_DEVICE', undefined);
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  return home;
}
