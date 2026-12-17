import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CLOUD_UPLOAD_LIMITS } from '@inkeep/openknowledge-core/uploads';
import { describe, expect, test } from 'vitest';
import { cloudUploadScope, describeAttachments, scanFolderForCloud } from './cloud-scan.ts';

describe('skill folder cloud scan', () => {
  test('carries companion files as inert skill bytes and any other file as an ordinary attachment', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ok-skill-cloud-scan-'));
    try {
      const skill = '.agents/skills/example';
      await mkdir(join(root, skill, 'scripts'), { recursive: true });
      await mkdir(join(root, skill, 'data'), { recursive: true });
      await writeFile(
        join(root, skill, 'SKILL.md'),
        '---\nname: example\ndescription: Example\n---\n',
      );
      await writeFile(join(root, skill, 'scripts/run.sh'), '#!/bin/sh\necho hello\n');
      await writeFile(join(root, skill, 'data/config.json'), '{"enabled":true}\n');
      await writeFile(join(root, skill, 'data/binary.md'), Buffer.from([0xff, 0x00, 0xfe]));
      await writeFile(join(root, skill, '.env'), 'SECRET=value\n');
      await writeFile(join(root, 'outside.sh'), '#!/bin/sh\n');
      await writeFile(join(root, 'outside.bin'), Buffer.from([0x00, 0x01]));
      const legacy = '.openknowledge/skills/legacy';
      await mkdir(join(root, legacy), { recursive: true });
      await writeFile(join(root, legacy, 'SKILL.md'), '# Legacy skill\n');
      await writeFile(join(root, legacy, 'logo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));

      const scope = cloudUploadScope(root, { projectDir: root });
      expect(scope.isSkillFolderFile(`${legacy}/logo.png`)).toBe(false);
      expect(scope.route(`${legacy}/logo.png`).route).toBe('out-of-scope');

      const scan = await scanFolderForCloud(root, {
        maxFileBytes: CLOUD_UPLOAD_LIMITS.maxSize,
        projectDir: root,
      });
      expect(scan.documents).toContain(`${skill}/SKILL.md`);
      expect(scan.documents).toContain('outside.sh');
      expect(scan.documents).toContain(`${skill}/scripts/run.sh`);
      expect(scan.documents).toContain(`${skill}/data/config.json`);
      expect(scan.attachments.map((entry) => entry.relPath)).toEqual([
        `${skill}/data/binary.md`,
        'outside.bin',
      ]);
      expect(scan.secrets).toEqual([`${skill}/.env`]);
      expect(scan.documents).not.toContain(`${legacy}/SKILL.md`);
      expect(scan.attachments.map((entry) => entry.relPath)).not.toContain(`${legacy}/logo.png`);

      const described = await describeAttachments(root, scan.attachments, { projectDir: root });
      expect(described).toEqual({
        imported: [
          expect.objectContaining({
            relPath: `${skill}/data/binary.md`,
            contentType: 'application/octet-stream',
            skillFile: true,
          }),
          expect.not.objectContaining({ skillFile: true }),
        ],
        folderSync: [],
      });
      expect(described.imported.at(-1)?.relPath).toBe('outside.bin');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test('a skill manifest and a page that read as UTF-8 are documents and never unreadable, while a Markdown file that is not UTF-8 is carried as a file', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ok-skill-cloud-scan-'));
    try {
      const skill = '.agents/skills/example';
      await mkdir(join(root, skill), { recursive: true });
      await writeFile(
        join(root, skill, 'SKILL.md'),
        '---\nname: example\ndescription: Example\n---\n',
      );
      await writeFile(join(root, 'notes.md'), '# Notes\n');
      await writeFile(join(root, 'latin1.md'), Buffer.from('# Caf\u00e9\n', 'latin1'));

      const scan = await scanFolderForCloud(root, {
        maxFileBytes: CLOUD_UPLOAD_LIMITS.maxSize,
        projectDir: root,
      });

      expect(scan.documents).toEqual([`${skill}/SKILL.md`, 'notes.md']);
      expect(scan.unreadableDocuments).toEqual([]);
      expect(scan.attachments.map((entry) => entry.relPath)).toEqual(['latin1.md']);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
