import { FALLBACK_LOCALE } from '@inkeep/openknowledge-core/i18n/resolve-locale';
import type { User, WriterCredit } from '@inkeep/openknowledge-core/public-api/schemas';
import type { Messages } from '@lingui/core';
import { afterEach, describe, expect, test } from 'vitest';
import { i18n } from '@/lib/i18n';
import arabicCatalog from '@/locales/ar/messages.json';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { messageContent, messageText } from './named-message';
import { type WriterCreditSurface, writerCreditLabel } from './writer-credit-label';

const omar: User = { userId: 'usr_omar', name: 'Omar', image: null, email: 'omar@example.com' };
const unnamed: User = { ...omar, name: '' };

const direct: WriterCredit = { createdBy: omar, actor: null };
const viaClaude: WriterCredit = { createdBy: omar, actor: { name: 'Claude Code' } };
const genericAgent: WriterCredit = { createdBy: omar, actor: { name: 'Agent' } };
const service: WriterCredit = { createdBy: null, actor: { name: 'OpenKnowledge' } };
const fileSystem: WriterCredit = { createdBy: null, actor: { name: 'File System' } };
const gitAuthor: WriterCredit = { createdBy: null, actor: { name: 'Git author (imported)' } };
const orphanAgent: WriterCredit = { createdBy: null, actor: { name: 'Agent' } };

afterEach(() => {
  i18n.activate(FALLBACK_LOCALE);
});

describe('writerCreditLabel', () => {
  test.for<{ case: string; credit: WriterCredit; surface: WriterCreditSurface; label: string }>([
    { case: 'person directly in history', credit: direct, surface: 'history', label: 'Omar' },
    { case: 'person directly in a mention', credit: direct, surface: 'mention', label: 'Omar' },
    {
      case: 'person and harness in history',
      credit: viaClaude,
      surface: 'history',
      label: 'Omar via Claude Code',
    },
    {
      case: 'person and harness in a mention',
      credit: viaClaude,
      surface: 'mention',
      label: "Omar's agent",
    },
    {
      case: 'person and an unnamed agent in history',
      credit: genericAgent,
      surface: 'history',
      label: "Omar's agent",
    },
    { case: 'system in history', credit: service, surface: 'history', label: 'OpenKnowledge' },
    { case: 'system in a mention', credit: service, surface: 'mention', label: 'OpenKnowledge' },
    {
      case: 'old file-system writer',
      credit: fileSystem,
      surface: 'history',
      label: 'File System',
    },
    {
      case: 'old imported Git author',
      credit: gitAuthor,
      surface: 'history',
      label: 'Git author (imported)',
    },
    {
      case: 'old agent with no person',
      credit: orphanAgent,
      surface: 'mention',
      label: 'An agent',
    },
    {
      case: 'no person and no software',
      credit: { createdBy: null, actor: null },
      surface: 'history',
      label: 'Unknown',
    },
    {
      case: 'person with no name directly',
      credit: { createdBy: unnamed, actor: null },
      surface: 'history',
      label: 'Someone',
    },
    {
      case: 'person with no name and a harness',
      credit: { createdBy: unnamed, actor: { name: 'Claude Code' } },
      surface: 'history',
      label: "Someone's agent",
    },
  ])('$case', ({ credit, surface, label }) => {
    expect(messageText(writerCreditLabel(credit, surface))).toBe(label);
  });

  test('Arabic puts the possessive before the person', () => {
    i18n.load('ar', arabicCatalog.messages as unknown as Messages);
    i18n.activate('ar');

    expect(messageText(writerCreditLabel(viaClaude, 'mention'))).toBe('وكيل Omar');
    expect(messageText(writerCreditLabel(viaClaude, 'history'))).toBe('Omar عبر Claude Code');
    expect(messageText(writerCreditLabel(orphanAgent, 'mention'))).toBe('وكيل');
    expect(messageText(writerCreditLabel(service, 'mention'))).toBe('OpenKnowledge');
  });

  test('the rich label isolates the person and the software as entity names', () => {
    const { container } = renderWithI18n(
      <p>{messageContent(writerCreditLabel(viaClaude, 'history'))}</p>,
    );

    expect(container.textContent).toBe('Omar via Claude Code');
    expect(
      [...container.querySelectorAll('[data-slot="entity-name"]')].map((node) => node.textContent),
    ).toEqual(['Omar', 'Claude Code']);
  });
});
