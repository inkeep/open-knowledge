import { FALLBACK_LOCALE } from '@inkeep/openknowledge-core/i18n/resolve-locale';
import type { User, WriterCredit } from '@inkeep/openknowledge-core/public-api/schemas';
import type { Messages } from '@lingui/core';
import { afterEach, describe, expect, onTestFinished, test } from 'vitest';
import { markPageAsCloudWeb } from '@/cloud-web/cloud-web-shell.test-helper';
import { i18n } from '@/lib/i18n';
import arabicCatalog from '@/locales/ar/messages.json';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { messageContent, messageText } from './named-message';
import { brainWriterCreditLabel, writerCreditLabel } from './writer-credit-label';

const omar: User = { userId: 'usr_omar', name: 'Omar', image: null, email: 'omar@example.com' };
const unnamed: User = { ...omar, name: '' };

const direct: WriterCredit = { createdBy: omar, actor: null };
const claude: WriterCredit = { createdBy: omar, actor: { name: 'Claude' } };
const genericAgent: WriterCredit = { createdBy: omar, actor: { name: 'Agent' } };
const service: WriterCredit = { createdBy: null, actor: { name: 'OpenKnowledge' } };
const fileSystem: WriterCredit = { createdBy: null, actor: { name: 'File System' } };
const gitAuthor: WriterCredit = { createdBy: null, actor: { name: 'Git author (imported)' } };
const orphanAgent: WriterCredit = { createdBy: null, actor: { name: 'Agent' } };

afterEach(() => {
  i18n.activate(FALLBACK_LOCALE);
});

describe('writerCreditLabel', () => {
  test.for<{ case: string; credit: WriterCredit; label: string }>([
    { case: 'person directly', credit: direct, label: 'Omar' },
    { case: "a person's named agent", credit: claude, label: "Omar's Claude" },
    {
      case: 'person and an unnamed agent',
      credit: genericAgent,
      label: "Omar's agent",
    },
    { case: 'system', credit: service, label: 'OpenKnowledge' },
    {
      case: 'old file-system writer',
      credit: fileSystem,
      label: 'File System',
    },
    {
      case: 'old imported Git author',
      credit: gitAuthor,
      label: 'Git author (imported)',
    },
    {
      case: 'old agent with no person',
      credit: orphanAgent,
      label: 'An agent',
    },
    {
      case: 'no person and no software',
      credit: { createdBy: null, actor: null },
      label: 'Unknown',
    },
    {
      case: 'person with no name directly',
      credit: { createdBy: unnamed, actor: null },
      label: 'Someone',
    },
    {
      case: 'person with no name and a harness',
      credit: { createdBy: unnamed, actor: { name: 'Claude' } },
      label: "Someone's agent",
    },
  ])('$case', ({ credit, label }) => {
    expect(messageText(writerCreditLabel(credit))).toBe(label);
  });

  test('Arabic puts the possessive before the person', () => {
    i18n.load('ar', arabicCatalog.messages as unknown as Messages);
    i18n.activate('ar');

    expect(messageText(writerCreditLabel(genericAgent))).toBe('وكيل Omar');
    expect(messageText(writerCreditLabel(claude))).toBe('Claude الخاص بـ Omar');
    expect(messageText(writerCreditLabel(orphanAgent))).toBe('وكيل');
    expect(messageText(writerCreditLabel(service))).toBe('OpenKnowledge');
  });

  test('the rich label isolates the person and the software as entity names', () => {
    const { container } = renderWithI18n(<p>{messageContent(writerCreditLabel(claude))}</p>);

    expect(container.textContent).toBe("Omar's Claude");
    expect(
      [...container.querySelectorAll('[data-slot="entity-name"]')].map((node) => node.textContent),
    ).toEqual(['Omar', 'Claude']);
  });
});

describe('brainWriterCreditLabel', () => {
  test.for<{ case: string; credit: WriterCredit; label: string }>([
    { case: 'person directly', credit: direct, label: 'Omar' },
    { case: "a person's named agent", credit: claude, label: "Omar's Claude" },
    { case: 'person and an unnamed agent', credit: genericAgent, label: "Omar's agent" },
  ])('on a Cloud brain, $case reads $label', ({ credit, label }) => {
    const cloudPage = markPageAsCloudWeb();
    onTestFinished(() => cloudPage.remove());
    expect(messageText(brainWriterCreditLabel(credit))).toBe(label);
  });

  test.for<{ case: string; credit: WriterCredit; label: string }>([
    { case: 'person directly', credit: direct, label: 'Omar' },
    { case: "a person's named agent", credit: claude, label: 'Claude' },
    { case: 'person and an unnamed agent', credit: genericAgent, label: 'An agent' },
    { case: 'system', credit: service, label: 'OpenKnowledge' },
  ])('in a local brain, $case reads $label', ({ credit, label }) => {
    expect(messageText(brainWriterCreditLabel(credit))).toBe(label);
  });
});
