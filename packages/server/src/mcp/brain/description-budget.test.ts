import { MCP_BRAIN_INDEX_MAX_CHARS } from '@inkeep/openknowledge-core';
import { BRAIN_SETTINGS } from '@inkeep/openknowledge-core/settings';
import { afterAll, describe, expect, test } from 'vitest';
import { connectFetchMcpClient } from '../client.test-helper.ts';
import { cloudMcpToolCatalog } from './catalog.ts';
import { deviceSettingsTool } from './device-settings.ts';
import { createFederatedMcpFetch } from './federated/http.ts';
import type { FederatedBrains, FederatedServeOptions } from './federated/types.ts';

const CLAUDE_CODE_TOOL_DESCRIPTION_LIMIT = 2048;
const DESCRIPTION_CEILING = 2000;

const projects: FederatedBrains = {
  list: async () => [],
  call: async () => {
    throw new Error('no brain call is made while listing tools');
  },
  callApi: async () => ({}),
};
const serve = createFederatedMcpFetch('0.0.0');
const connect = (options: FederatedServeOptions = {}) =>
  connectFetchMcpClient(
    'https://description-budget.invalid/mcp',
    async (url, init) => {
      const request = new Request(String(url), init as RequestInit);
      return serve(request, await request.clone().json(), projects, options);
    },
    { era: 'modern' },
  );
const client = await connect();
const appClient = await connect({ deviceSettings: deviceSettingsTool() });
const cloudClient = await connect({ cloudHosted: true });
const listedTools = (await client.listTools()).tools;
const appListedTools = (await appClient.listTools()).tools;
const cloudListedTools = (await cloudClient.listTools()).tools;
const describedTools = listedTools.map(({ name, description }) => ({
  name,
  description: description ?? '',
}));
const descriptionOf = (name: string) =>
  describedTools.find((tool) => tool.name === name)?.description ?? '';

afterAll(async () => {
  await client.close();
  await appClient.close();
  await cloudClient.close();
});

describe('federated tool descriptions stay inside the smallest client budget', () => {
  test.each(['brains', 'search', 'workspaces'])(
    '%s keeps room for the list it ends with',
    (tool) => {
      const listed = [...listedTools, ...appListedTools, ...cloudListedTools].filter(
        ({ name }) => name === tool,
      );
      expect(listed.length).toBeGreaterThan(0);
      for (const { description } of listed)
        expect(
          Buffer.byteLength(description ?? '') + 2 + MCP_BRAIN_INDEX_MAX_CHARS,
        ).toBeLessThanOrEqual(DESCRIPTION_CEILING);
    },
  );

  test('every tool a federated server lists is measured', () => {
    expect(describedTools.map((tool) => tool.name)).toEqual([
      'brains',
      'exec',
      'properties',
      'versions',
      'skills',
      'search',
      'comments',
      'trash',
      'upload',
      'read_asset',
      'links',
      'settings',
      'members',
      'invitations',
      'share',
      'shared_with_me',
      'publish',
      'skill_registry',
      'workspaces',
      'account',
      'bug_report',
    ]);
  });

  test('the app-kind settings description lists both device operations within the budget', () => {
    const settings = appListedTools.find((tool) => tool.name === 'settings');
    expect(settings?.description).toContain('`get_device`');
    expect(settings?.description).toContain('`update_device`');
    expect(Buffer.byteLength(settings?.description ?? '', 'utf8')).toBeLessThanOrEqual(
      DESCRIPTION_CEILING,
    );
  });

  test.each(describedTools)('$name', ({ name, description }) => {
    const bytes = Buffer.byteLength(description, 'utf8');
    expect(description.length, `${name} has no description`).toBeGreaterThan(0);
    expect(description, `${name} must lead with OpenKnowledge`).toMatch(/^OpenKnowledge\b/);
    expect(/<[a-z][^>]*>/i.test(description), `${name} contains an XML tag`).toBe(false);
    expect(
      bytes,
      `${name} is ${bytes} UTF-8 bytes. Claude Code truncates a tool description at ${CLAUDE_CODE_TOOL_DESCRIPTION_LIMIT} (observed 2026-09-15 against the deployed cloud), so the ceiling here is ${DESCRIPTION_CEILING}. Cut detail rather than raising it; the rules an agent needs before it acts come first.`,
    ).toBeLessThanOrEqual(DESCRIPTION_CEILING);
  });

  test.each(['brains', 'search'])('%s says when the user means OpenKnowledge', (name) => {
    expect(descriptionOf(name)).toContain('notes, docs, runbooks or knowledge base');
  });

  test.each(['content.attachmentFolderPath', 'validation.links'])(
    "settings names %s, a shared setting its text gives as an example, the way that setting's own description opens",
    (name) => {
      const [opening = ''] =
        BRAIN_SETTINGS.find((entry) => entry.name === name)?.description.split(/[.,:]/) ?? [];
      expect(opening).not.toBe('');
      expect(descriptionOf('settings')).toContain(
        opening.charAt(0).toLowerCase() + opening.slice(1),
      );
    },
  );

  test('comments says to find who to mention with the members list', () => {
    expect(descriptionOf('comments')).toContain("`user.userId` from the `members` tool's `list`");
    expect(descriptionOf('comments')).not.toContain('<@u:');
  });

  test('links says its answers trail edits and can mix states mid-read, with no error clause', () => {
    const lag = descriptionOf('links')
      .split('\n')
      .filter((line) => line.startsWith('Link answers'));
    expect(lag).toEqual([
      'Link answers can trail recent edits, usually within about 30 seconds. A whole-brain read (`list_dead` unfiltered, `list_orphans`, `list_hubs`) can mix states from just before and after an edit made during it.',
    ]);
  });

  test('links names the documents OpenKnowledge Cloud keeps no links for', () => {
    expect(
      descriptionOf('links')
        .split('\n')
        .filter((line) => line.startsWith('On Cloud')),
    ).toEqual([
      "On Cloud, links in a root dot folder's skill `SKILL.md` or in the system document are not indexed: link answers miss them, so a document only they link to is an orphan.",
    ]);
  });

  test.each(['brains', 'exec'])(
    '%s says brain results carry brainSkills and how to read one',
    (name) => {
      expect(descriptionOf(name)).toMatch(/`brainSkills`[^\n]*`cat`[^\n]*`path`/);
    },
  );

  test.each(listedTools)(
    '$name leaves using a brain skill to the user rather than telling the agent to follow one',
    (tool) => {
      expect(JSON.stringify(tool)).not.toMatch(/\bfollow (it|them)\b|before acting/i);
    },
  );
});

describe('every federated tool carries the annotations a connector directory lists', () => {
  test.each(listedTools)('$name', ({ name, annotations }) => {
    expect(annotations?.title, `${name} has no annotations.title`).toMatch(/\S/);
    expect(typeof annotations?.readOnlyHint, `${name} has no readOnlyHint`).toBe('boolean');
    expect(typeof annotations?.destructiveHint, `${name} has no destructiveHint`).toBe('boolean');
  });

  test('the /v1/mcp-tools reference lists the hosted Cloud MCP tools with the same titles, effects and output schemas', () => {
    const listed = (tool: {
      readonly name: string;
      readonly readOnly: boolean;
      readonly title: string;
      readonly outputSchema: unknown;
    }) =>
      [
        tool.name,
        { title: tool.title, readOnly: tool.readOnly, outputSchema: tool.outputSchema },
      ] as const;
    expect(new Map(cloudMcpToolCatalog().map(listed))).toEqual(
      new Map(
        cloudListedTools.map(({ name, annotations, outputSchema }) =>
          listed({
            name,
            title: annotations?.title ?? '',
            readOnly: annotations?.readOnlyHint === true,
            outputSchema,
          }),
        ),
      ),
    );
  });
});
