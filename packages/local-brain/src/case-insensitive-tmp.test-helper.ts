import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export function probeCaseInsensitiveTmp(): boolean {
  const dir = mkdtempSync(join(tmpdir(), 'ok-projector-case-probe-'));
  try {
    writeFileSync(join(dir, 'Probe.md'), 'x');
    return existsSync(join(dir, 'probe.md'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
