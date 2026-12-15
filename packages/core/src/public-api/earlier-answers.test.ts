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
const writeAnswer = { summary: { value: 'Fix typo' } };
const writeFilled = { summary: { value: 'Fix typo', hint: null, truncatedFrom: null } };
const lostThread = { passage: { kind: 'lost' } };
const lostThreadFilled = { passage: { kind: 'lost', reason: null } };

const EARLIER_ANSWERS: readonly (readonly [string, unknown, unknown])[] = [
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
  ['local_me_settings_update', settingsAnswer, settingsFilled],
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
  ['brains_comments_list', { items: [lostThread] }, { items: [lostThreadFilled] }],
  ['brains_comments_get', lostThread, lostThreadFilled],
  ['brains_comments_create', lostThread, lostThreadFilled],
  ['brains_comments_update', lostThread, lostThreadFilled],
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
