import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { cliFetch, createTestServer, type TestServer } from './test-harness.ts';

function seedBrainPlugin(contentDir: string): void {
  const pluginsDir = join(contentDir, '.claude', 'plugins');
  const installPath = join(pluginsDir, 'cache', 'zz-plug');
  for (const skill of ['plug-one', 'plug-two']) {
    const dir = join(installPath, 'skills', skill);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'SKILL.md'),
      `---\nname: ${skill}\ndescription: fixture plugin skill\n---\n# ${skill}\n`,
    );
  }
  writeFileSync(
    join(pluginsDir, 'installed_plugins.json'),
    JSON.stringify({
      version: 2,
      plugins: {
        'zz-plug@mkt': [
          {
            scope: 'project',
            projectPath: realpathSync(contentDir),
            installPath,
            version: '1.0.0',
            lastUpdated: '2026-01-01T00:00:00Z',
          },
        ],
      },
    }),
  );
}

describe('project-scope Claude plugin skills in /v1/local/skills/detected', () => {
  let contentDir: string;
  let server: TestServer;

  beforeEach(async () => {
    contentDir = mkdtempSync(join(tmpdir(), 'ok-plugin-detected-'));
    seedBrainPlugin(contentDir);
    server = await createTestServer({ contentDir, configHomedirOverride: contentDir });
  });
  afterEach(async () => {
    await server.cleanup();
    rmSync(contentDir, { recursive: true, force: true });
  });

  test('lists the plugin skills with their plugin', async () => {
    const res = await cliFetch(`http://127.0.0.1:${server.port}/v1/local/skills/detected`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      items: Array<{ name: string; plugin: { name: string } | null }>;
    };
    const plugged = body.items
      .filter((skill) => skill.plugin?.name === 'zz-plug')
      .map((skill) => skill.name);
    expect(plugged.sort()).toEqual(['plug-one', 'plug-two']);
  });
});
