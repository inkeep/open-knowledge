import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import { connectFetchMcpClient } from '@inkeep/openknowledge-server/testing';
import { expect, test, vi } from 'vitest';
import { bootNodeBrain } from './boot.ts';
import { localTokenResolver } from './token-resolver.ts';

const BRAIN_ID = '12345678-1234-4234-8234-123456789012';
const dest = '.agents/skills/replacement';
const oldSkill = '---\nname: replacement\ndescription: Before.\n---\n# Before\n';
const newSkill = '---\nname: replacement\ndescription: After.\n---\n# After\n';
const seed = (path: string, text: string) =>
  `mkdir -p "$(dirname '${path}')" && cat > '${path}' <<'SEED'\n${text}SEED`;

for (const surface of ['mcp', 'studio'] as const) {
  for (const change of ['obsolete-folders', 'path-kinds'] as const) {
    test(`${surface} import handles ${change} while preserving unrelated paths`, async () => {
      const refusesCompanions = change === 'path-kinds';
      const directory = await mkdtemp(join(tmpdir(), 'skill-import-replace-'));
      const files: Record<string, string> = {
        'SKILL.md': newSkill,
        'references/new.md': '# New reference\n',
        'unchanged.md': '# Unchanged\n',
        ...(change === 'path-kinds'
          ? { flat: 'Now a file\n', 'expanded/guide.md': '# Now a folder\n' }
          : {}),
      };
      const nativeFetch = globalThis.fetch;
      const marketplaceFetch: typeof fetch = async (input, init) => {
        const url = input instanceof Request ? input.url : String(input);
        if (url === 'https://skills.sh/api/download/acme/replacement/replacement')
          return Response.json({
            files: Object.entries(files).map(([path, contents]) => ({ path, contents })),
            hash: 'h',
          });
        return nativeFetch(input, init);
      };
      vi.stubGlobal('fetch', marketplaceFetch);
      let host: Awaited<ReturnType<typeof bootNodeBrain>> | undefined;
      let client: Awaited<ReturnType<typeof connectFetchMcpClient>> | undefined;
      try {
        host = await bootNodeBrain({
          diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
          databasePath: join(directory, 'project.sqlite'),
          brainId: BRAIN_ID,
          principalResolver: localTokenResolver('replace-secret', 'replace-person'),
          fetch: marketplaceFetch,
        });
        const authorized = (input: string | URL, init?: RequestInit) => {
          const headers = new Headers(init?.headers);
          if (!headers.has('openknowledge-connection-type'))
            headers.set('openknowledge-connection-type', 'cli');
          headers.set('authorization', 'Bearer replace-secret');
          return nativeFetch(input, { ...init, headers });
        };
        const connected = await connectFetchMcpClient(`${host.url}/mcp`, authorized);
        client = connected;
        const exec = async (command: string) => {
          const result = await connected.callTool({ name: 'exec', arguments: { command } });
          expect(result.structuredContent).toMatchObject({ exitCode: 0 });
          return result.structuredContent as { stdout: string };
        };
        await exec(
          [
            seed(`${dest}/SKILL.md`, oldSkill),
            seed(`${dest}/obsolete/deep/old.md`, '# Obsolete\n'),
            seed(`${dest}/references/old.md`, '# Old reference\n'),
            seed(`${dest}/unchanged.md`, '# Unchanged\n'),
            `mkdir -p ${dest}/empty`,
            seed(`${dest}-other/SKILL.md`, '# Other skill\n'),
            seed('notes.md', '# Outside\n'),
            ...(change === 'path-kinds'
              ? [
                  seed(`${dest}/flat/old.md`, '# Old nested\n'),
                  seed(`${dest}/expanded`, 'Old file\n'),
                ]
              : []),
          ].join('\n'),
        );
        const snapshot = () => exec(`find ${dest}; cat ${dest}/SKILL.md`);
        const before = await snapshot();
        const importSkill = async (replace: boolean) => {
          if (surface === 'mcp') {
            const result = await connected.callTool({
              name: 'skills',
              arguments: {
                op: {
                  kind: 'import',
                  source: 'acme/replacement',
                  skill: 'replacement',
                  replace,
                },
              },
            });
            const { error } = result.structuredContent as { error?: { code: string } };
            expect(error?.code, JSON.stringify(result.structuredContent)).toBe(
              refusesCompanions
                ? 'not-implemented'
                : replace
                  ? undefined
                  : 'document-already-exists',
            );
          } else {
            const response = await authorized(`${host?.url}/v1/brains/${BRAIN_ID}/skills/import`, {
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                'openknowledge-connection-type': 'cli',
              },
              body: JSON.stringify({
                source: 'acme/replacement',
                skill: 'replacement',
                replace,
              }),
            });
            const body = (await response.json()) as { code?: string };
            expect(response.status, JSON.stringify(body)).toBe(
              refusesCompanions ? 501 : replace ? 200 : 409,
            );
            if (refusesCompanions) expect(body.code).toBe('NOT_IMPLEMENTED');
          }
        };
        await importSkill(false);
        expect(await snapshot()).toEqual(before);
        await importSkill(true);
        if (refusesCompanions) {
          expect(await snapshot()).toEqual(before);
          return;
        }
        const expectedPaths = [
          dest,
          `${dest}/SKILL.md`,
          `${dest}/references`,
          `${dest}/references/new.md`,
          `${dest}/unchanged.md`,
        ].sort();
        expect((await exec(`find ${dest}`)).stdout.trim().split('\n').sort()).toEqual(
          expectedPaths,
        );
        for (const [path, text] of Object.entries(files))
          expect((await exec(`cat ${dest}/${path}`)).stdout).toBe(text);
        expect((await exec(`cat ${dest}-other/SKILL.md notes.md`)).stdout).toBe(
          '# Other skill\n# Outside\n',
        );
      } finally {
        await client?.close();
        await host?.close();
        vi.unstubAllGlobals();
        await rm(directory, { recursive: true, force: true });
      }
    });
  }
}
