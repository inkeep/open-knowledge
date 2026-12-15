import { describe, expect, test, vi } from 'vitest';
import type { BrainApplication } from '../brain-application.ts';
import { type StudioSkillHost, studioSkillStores } from './studio-store.ts';

type SkillAssetWrite = Parameters<NonNullable<StudioSkillHost['writeSkillAsset']>>[0];

function storesRecordingWrites() {
  const writes: SkillAssetWrite[] = [];
  const application = {
    skills: {},
    docRegistry: { catalogSnapshot: () => [], folderGraph: () => [] },
  } as unknown as BrainApplication;
  const stores = studioSkillStores(application, {
    runSkillCommand: vi.fn(),
    readStoredHead: vi.fn(),
    writeSkillAsset: async (request) => {
      writes.push(request);
    },
  });
  if (stores === undefined) throw new Error('expected studio skill stores');
  return { stores, writes };
}

describe('the credit a skill companion write carries', () => {
  test.each([
    {
      who: 'a member in the app studio',
      writer: { id: 'person', refusalHandler: 'skill/import', displayName: 'Person' },
      actor: 'person',
      onBehalfOf: null,
    },
    {
      who: 'the MCP skills tool',
      writer: {
        id: 'agent-claude-code',
        refusalHandler: 'skills',
        session: 'mcp-conn-1',
        onBehalfOf: 'person',
      },
      actor: 'agent-claude-code',
      onBehalfOf: 'person',
    },
    {
      who: 'an agent over /v1',
      writer: {
        id: 'agent-claude-code',
        refusalHandler: 'public-api',
        session: 'api-conn-1',
        onBehalfOf: 'person',
      },
      actor: 'agent-claude-code',
      onBehalfOf: 'person',
    },
    {
      who: 'a principal over /v1 with no agent named',
      writer: { id: 'person', refusalHandler: 'public-api' },
      actor: 'person',
      onBehalfOf: null,
    },
  ] as const)(
    '$who writes it crediting $actor on behalf of $onBehalfOf',
    async ({ writer, actor, onBehalfOf }) => {
      const { stores, writes } = storesRecordingWrites();

      await stores(writer).writeSkillAsset?.(
        '.agents/skills/writer/assets/logo.png',
        new Uint8Array([1]),
      );

      expect(writes).toEqual([
        expect.objectContaining({
          path: '.agents/skills/writer/assets/logo.png',
          principalId: 'person',
          attribution: expect.objectContaining({ actor }),
        }),
      ]);
      expect(writes[0]?.attribution.onBehalfOf).toBe(onBehalfOf);
    },
  );
});
