import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { bootFolderHostRig, type FolderHostRig } from './folder-host-rig.test-helper.ts';

let rig: FolderHostRig;

function skill(name: string, body: string): [string, string] {
  return [`.claude/skills/${name}/SKILL.md`, body];
}

beforeAll(async () => {
  rig = await bootFolderHostRig(
    Object.fromEntries([
      ['alpha.md', '# Alpha\n\nLinks to [[beta]].\n'],
      ['beta.md', '# Beta\n\nBody.\n'],
      skill('openknowledge', '---\nname: openknowledge\n---\n\n# OK\n'),
      skill(
        'open-knowledge-pack-worldbuilding',
        '---\nname: open-knowledge-pack-worldbuilding\n---\n\n# Pack\n',
      ),
      skill('team-notes', '---\nname: team-notes\n---\n\n# Team\n'),
    ]),
  );
}, 60_000);

afterAll(async () => {
  await rig?.close();
});

describe('link graph managed-skill flagging', () => {
  test("brain skills are graph nodes; only OK's own bundle is flagged", async () => {
    const res = await fetch(`${rig.url}/v1/brains/local/links/graph`, {
      headers: { 'openknowledge-connection-type': 'cli' },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      nodes: Array<{ kind: string; path?: string; managed?: boolean }>;
    };
    const flagByPath = new Map(
      body.nodes.filter((n) => n.kind === 'document').map((n) => [n.path, n.managed]),
    );

    expect([...flagByPath.keys()].sort()).toEqual([
      '.claude/skills/open-knowledge-pack-worldbuilding/SKILL.md',
      '.claude/skills/openknowledge/SKILL.md',
      '.claude/skills/team-notes/SKILL.md',
      'alpha.md',
      'beta.md',
    ]);
    expect([...flagByPath.values()].every((flag) => typeof flag === 'boolean')).toBe(true);

    expect([...flagByPath.entries()].filter(([, flagged]) => flagged).map(([n]) => n)).toEqual([
      '.claude/skills/openknowledge/SKILL.md',
    ]);
  });
});
