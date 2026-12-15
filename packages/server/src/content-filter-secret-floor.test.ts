import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import {
  createContentFilter,
  createContentFilterAsync,
  isPathAlwaysWithheld,
  isPathWithheldFromReads,
} from './content-filter.ts';

const SKILL = '.agents/skills/x';

const WIDENED_SECRETS = [
  '.envrc',
  '.pypirc',
  '.yarnrc.yml',
  'prod.tfvars',
  'terraform.tfstate',
  'kubeconfig',
  '.htpasswd',
  '.config/gh/hosts.yml',
] as const;

const KEYNOTE_BYTES = Uint8Array.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x08, 0x00, 0x08]);
const PEM_BYTES = new TextEncoder().encode(
  '-----BEGIN PRIVATE KEY-----\nMIIE\n-----END PRIVATE KEY-----\n',
);

describe.each([
  ['sync', createContentFilter],
  ['async', createContentFilterAsync],
] as const)('the secret floor of a %s content filter', (_, factory) => {
  let contentDir: string;

  const write = (relPath: string, bytes: Uint8Array | string) => {
    mkdirSync(dirname(join(contentDir, relPath)), { recursive: true });
    writeFileSync(join(contentDir, relPath), bytes);
  };

  const filterFor = () =>
    factory({
      projectDir: contentDir,
      contentDir,
      inPlaceSkillDirs: new Set([SKILL]),
      skillRootPaths: new Set(['.agents/skills']),
    });

  beforeEach(() => {
    contentDir = mkdtempSync(join(tmpdir(), 'ok-secret-floor-'));
    write(`${SKILL}/SKILL.md`, '---\nname: x\ndescription: X\n---\n# X\n');
    write(`${SKILL}/run.sh`, '#!/bin/sh\necho ok\n');
  });

  afterEach(() => {
    rmSync(contentDir, { recursive: true, force: true });
  });

  test('withholds every widened secret name at the root and inside a skill folder', async () => {
    const filter = await filterFor();
    expect(filter.isSkillFolderFile(`${SKILL}/run.sh`)).toBe(true);
    for (const name of WIDENED_SECRETS) {
      write(name, 'TOKEN=abc\n');
      write(`${SKILL}/${name}`, 'TOKEN=abc\n');
      expect(`${name}=${filter.isPathIgnored(name)}`).toBe(`${name}=true`);
      expect(`${name}=${filter.isExcluded(name)}`).toBe(`${name}=true`);
      const inSkill = `${SKILL}/${name}`;
      expect(`${inSkill}=${filter.isSkillFolderFile(inSkill)}`).toBe(`${inSkill}=false`);
      expect(`${inSkill}=${filter.isPathIgnored(inSkill)}`).toBe(`${inSkill}=true`);
    }
  });

  test('a Keynote deck on disk passes the floor while a PEM key with the same suffix does not', async () => {
    write('slides/deck.key', KEYNOTE_BYTES);
    write('certs/server.key', PEM_BYTES);
    write(`${SKILL}/deck.key`, KEYNOTE_BYTES);
    write(`${SKILL}/server.key`, PEM_BYTES);
    const filter = await filterFor();

    expect(filter.isPathIgnored('slides/deck.key')).toBe(false);
    expect(filter.isPathIgnored('certs/server.key')).toBe(true);
    expect(filter.isExcluded('certs/server.key')).toBe(true);
    expect(filter.isSkillFolderFile(`${SKILL}/deck.key`)).toBe(true);
    expect(filter.isSkillFolderFile(`${SKILL}/server.key`)).toBe(false);
  });

  test('a .key path whose bytes cannot be read as a regular file stays withheld', async () => {
    write('slides/deck.zip', KEYNOTE_BYTES);
    symlinkSync(join(contentDir, 'slides/deck.zip'), join(contentDir, 'slides/linked.key'));
    mkdirSync(join(contentDir, 'slides/package.key'));
    const filter = await filterFor();

    expect(filter.isPathIgnored('slides/missing.key')).toBe(true);
    expect(filter.isPathIgnored('slides/linked.key')).toBe(true);
    expect(filter.isPathIgnored('slides/package.key')).toBe(true);
  });

  test.skipIf(process.platform === 'win32')(
    'a named pipe called .key is withheld without waiting for a writer',
    async () => {
      execFileSync('mkfifo', [join(contentDir, 'pipe.key')]);
      const filter = await filterFor();

      expect(filter.isPathIgnored('pipe.key')).toBe(true);
      expect(filter.isExcluded('pipe.key')).toBe(true);
    },
  );
});

describe('the path-only floors, which never read bytes', () => {
  test('withhold every widened secret name', () => {
    for (const name of WIDENED_SECRETS) {
      expect(`${name}=${isPathAlwaysWithheld(name)}`).toBe(`${name}=true`);
      expect(`${name}=${isPathWithheldFromReads(name)}`).toBe(`${name}=true`);
    }
  });

  test('withhold every .key file, since its bytes are unknown', () => {
    expect(isPathAlwaysWithheld('slides/deck.key')).toBe(true);
    expect(isPathWithheldFromReads('slides/deck.key')).toBe(true);
  });

  test('admit a Keynote deck when the caller supplies its bytes', () => {
    expect(isPathAlwaysWithheld('slides/deck.key', () => KEYNOTE_BYTES)).toBe(false);
    expect(isPathAlwaysWithheld('certs/server.key', () => PEM_BYTES)).toBe(true);
  });
});
