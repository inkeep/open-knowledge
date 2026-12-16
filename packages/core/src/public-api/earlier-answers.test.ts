import { describe, expect, test } from 'vitest';
import { localApiContract } from '../local-api/contract.ts';
import { publicApiContract } from './contract.ts';
import { earlierAnswerOf } from './earlier-answers.ts';
import { listPublicApiProcedures } from './procedures.ts';

const procedures = new Map(
  [publicApiContract, localApiContract].flatMap((contract) =>
    listPublicApiProcedures(contract).map((procedure) => [procedure.route.operationId, procedure]),
  ),
);

const settingsAnswer = { settings: { name: { value: 1 } } };
const settingsFilled = { settings: { name: { value: 1, changeBlocked: null } } };
const writeAnswer = {
  summary: { value: 'Fix typo' },
  brokenLinks: [
    { localTarget: {} },
    { href: 'missing.md' },
    { localTarget: { fallbackTarget: 'Guide.md' } },
  ],
};
const writeFilled = {
  summary: { value: 'Fix typo', hint: null, truncatedFrom: null },
  brokenLinks: [
    { localTarget: { fallbackTarget: null } },
    { href: 'missing.md' },
    { localTarget: { fallbackTarget: 'Guide.md' } },
  ],
};
const lostThread = { target: { kind: 'text' }, passage: { kind: 'lost' } };
const lostThreadFilled = {
  target: { kind: 'text', quote: null, prefix: null, suffix: null },
  passage: { kind: 'lost', reason: null },
};

const EARLIER_ANSWERS: readonly (readonly [string, unknown, unknown])[] = [
  ['local_agents_catalog_get', { agents: [] }, { agents: [], registryUnreachable: false }],
  [
    'local_agents_applyIntegrations',
    { actions: [{ action: 'written' }, { action: 'failed', errorId: 'write-failed' }] },
    {
      actions: [
        { action: 'written', errorId: null },
        { action: 'failed', errorId: 'write-failed' },
      ],
    },
  ],
  ['brains_settings_get', settingsAnswer, settingsFilled],
  ['brains_settings_update', settingsAnswer, settingsFilled],
  ['local_device_settings_get', settingsAnswer, settingsFilled],
  ['local_device_settings_update', settingsAnswer, settingsFilled],
  ['local_device_brains_settings_get', settingsAnswer, settingsFilled],
  ['local_device_brains_settings_update', settingsAnswer, settingsFilled],
  [
    'local_me_settings_get',
    { ...settingsAnswer, savedThemesInUse: [{ scheme: { name: 'Ocean' } }] },
    { ...settingsFilled, savedThemesInUse: [{ scheme: { name: 'Ocean', author: null } }] },
  ],
  ['local_me_settings_update', settingsAnswer, { ...settingsFilled, savedThemesInUse: [] }],
  [
    'local_me_settings_themes_list',
    { items: [{ scheme: { name: 'Ocean' } }] },
    { items: [{ scheme: { name: 'Ocean', author: null } }] },
  ],
  ['local_me_settings_themes_get', { scheme: {} }, { scheme: { author: null } }],
  ['local_me_settings_themes_create', { scheme: {} }, { scheme: { author: null } }],
  ['local_me_settings_themes_update', { scheme: {} }, { scheme: { author: null } }],
  ['brains_space_get', { state: 'ok' }, { state: 'ok', resumeBelowBytes: null }],
  ['brains_server_get', {}, { uploadLimits: null, trashRetentionDays: null }],
  [
    'brains_search',
    { items: [{ id: 'doc_1', kind: 'document' }, { kind: 'heading' }] },
    { items: [{ id: 'doc_1', kind: 'document', snippet: null }, { kind: 'heading' }] },
  ],
  [
    'local_comments_mentionCandidates_list',
    { candidates: [] },
    { candidates: [], people: [], peopleComplete: false },
  ],
  ['brains_comments_list', { items: [lostThread] }, { items: [lostThreadFilled] }],
  ['brains_comments_get', lostThread, lostThreadFilled],
  ['brains_comments_create', lostThread, lostThreadFilled],
  ['brains_comments_update', lostThread, lostThreadFilled],
  ['brains_comments_delete', lostThread, lostThreadFilled],
  ['brains_comments_messages_create', { thread: lostThread }, { thread: lostThreadFilled }],
  ['brains_comments_messages_update', { thread: lostThread }, { thread: lostThreadFilled }],
  ['brains_comments_messages_delete', { thread: lostThread }, { thread: lostThreadFilled }],
  ['brains_documents_create', writeAnswer, writeFilled],
  ['brains_documents_content_write', writeAnswer, writeFilled],
  ['brains_documents_content_findReplace', writeAnswer, writeFilled],
  ['brains_documents_content_frontmatter_patch', writeAnswer, writeFilled],
  ['brains_documents_versions_restore', { version: null }, { version: null, summary: null }],
];

describe('operations whose reply now sends null for a field earlier builds left out', () => {
  test.each(EARLIER_ANSWERS)('%s fills in an earlier answer', (operationId, earlier, filled) => {
    const fill = procedures.get(operationId)?.meta.earlierAnswer;
    expect(fill).toBeTypeOf('function');
    expect(fill?.(earlier)).toEqual(filled);
  });

  test('earlierAnswerOf finds a public operation’s fill-in by its ID', () => {
    expect(earlierAnswerOf('brains_search')).toBe(
      procedures.get('brains_search')?.meta.earlierAnswer,
    );
    expect(earlierAnswerOf('brains_get')).toBeUndefined();
  });
});
