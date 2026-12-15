import { act } from '@testing-library/react';
import { expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { EntityName } from '@/components/entity-name';
import { BaseToaster } from '@/components/ui/base-toast';
import { dynamicActivate } from '@/lib/activate-locale';
import { toast } from '@/lib/toast';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { announceSkillImport } from './skill-import-toast';

const tray = page.getByRole('region', { name: 'Notifications', exact: true });

async function mountToaster() {
  await act(async () => {
    renderWithI18n(<BaseToaster />);
  });
}

test('a skill upload shows its name and each warning as separate notices', async () => {
  await mountToaster();

  act(() => {
    announceSkillImport('upload', {
      name: 'release-notes',
      warnings: ['Some frontmatter keys were omitted.', 'The upstream copy is unchanged.'],
    });
  });

  await expect
    .element(tray.getByRole('dialog', { name: 'Uploaded release-notes.', exact: true }))
    .toHaveAttribute('data-type', 'success');
  await expect
    .element(tray.getByRole('dialog', { name: 'Some frontmatter keys were omitted.' }))
    .toHaveAttribute('data-type', 'warning');
  await expect
    .element(tray.getByRole('dialog', { name: 'The upstream copy is unchanged.' }))
    .toHaveAttribute('data-type', 'warning');
  expect(tray.getByRole('dialog').elements()).toHaveLength(3);
});

test('identical uploads and imports describe the matching outcome', async () => {
  await mountToaster();
  act(() => {
    announceSkillImport('upload', { name: 'release-notes', alreadyImported: true });
    announceSkillImport('import', { name: 'daily-review', alreadyImported: true });
  });

  const upload = tray.getByRole('dialog', { name: /^release-notes / });
  const imported = tray.getByRole('dialog', { name: /^daily-review / });
  await expect.element(upload).toBeVisible();
  await expect.element(imported).toBeVisible();
  expect(upload.element()).toHaveAccessibleName(
    'release-notes was already added (identical content).',
  );
  expect(imported.element()).toHaveAccessibleName(
    'daily-review was already imported (identical content).',
  );
  expect(tray.getByRole('dialog').elements()).toHaveLength(2);
});

test('a reordered import title preserves the literal name and wraps it within the card', async ({
  onTestFinished,
}) => {
  onTestFinished(() => act(() => dynamicActivate('en')));
  await dynamicActivate('ko');
  const { innerWidth, innerHeight } = window;
  onTestFinished(() => page.viewport(innerWidth, innerHeight));
  await page.viewport(320, 480);
  await mountToaster();

  const literal = '<br/> handling “draft”';
  const longName = `notes-${'workspace'.repeat(12)}-مراجعة`;
  act(() => {
    announceSkillImport('import', { name: literal });
    announceSkillImport('import', { name: longName });
  });

  const literalTitle = page.getByRole('heading', { name: /handling “draft”/ });
  await expect.element(literalTitle).toBeVisible();
  expect(literalTitle.element()).toHaveAccessibleName(`${literal}을 가져왔습니다.`);
  await expect.element(literalTitle.getByText(literal, { exact: true })).toHaveTextContent(literal);

  const title = page.getByRole('heading', { name: `${longName}을 가져왔습니다.`, exact: true });
  await expect.element(title).toBeVisible();
  const heading = title.element();
  const name = title.getByText(longName, { exact: true }).element();
  expect(name.tagName).toBe('BDI');
  expect(getComputedStyle(name).unicodeBidi).toBe('isolate');
  expect(getComputedStyle(heading).fontWeight).toBe('500');
  expect(getComputedStyle(name).fontWeight).toBe('600');
  await document.fonts.ready;
  const range = document.createRange();
  range.selectNodeContents(name);
  const lines = [...range.getClientRects()];
  const titleBounds = heading.getBoundingClientRect();
  expect(range.getBoundingClientRect().height).toBeGreaterThan(
    Number.parseFloat(getComputedStyle(heading).lineHeight) * 1.5,
  );
  for (const line of lines) {
    expect(line.left).toBeGreaterThanOrEqual(titleBounds.left - 1);
    expect(line.right).toBeLessThanOrEqual(titleBounds.right + 1);
  }
  expect(titleBounds.right).toBeLessThanOrEqual(window.innerWidth);
});

test('a name in a notice body takes full ink while prose and code keep their own styling', async () => {
  await act(async () => {
    renderWithI18n(
      <>
        <p className="text-muted-foreground">
          Reviewing <EntityName>daily-review</EntityName>.
        </p>
        <BaseToaster />
      </>,
    );
  });
  act(() => {
    toast.show({
      title: 'Review ready',
      description: (
        <p>
          Open <EntityName>daily-review</EntityName> at <code>skills/daily-review/SKILL.md</code>.
        </p>
      ),
    });
  });

  const card = tray.getByRole('dialog', { name: 'Review ready' });
  await expect
    .element(card)
    .toHaveAccessibleDescription('Open daily-review at skills/daily-review/SKILL.md.');
  const name = card.getByText('daily-review', { exact: true }).element();
  const body = card.getByText(/^Open .* at .*SKILL\.md\.$/).element();
  const title = card.getByRole('heading', { name: 'Review ready' }).element();
  const code = card.getByText('skills/daily-review/SKILL.md', { exact: true }).element();
  const prose = page.getByText(/^Reviewing daily-review\.$/);
  const proseName = prose.getByText('daily-review', { exact: true }).element();

  expect(getComputedStyle(body).fontWeight).toBe('400');
  expect(getComputedStyle(name).fontWeight).toBe('500');
  expect(getComputedStyle(name).color).toBe(getComputedStyle(title).color);
  expect(getComputedStyle(name).color).not.toBe(getComputedStyle(body).color);
  expect(getComputedStyle(proseName).color).toBe(getComputedStyle(prose.element()).color);
  expect(getComputedStyle(proseName).fontWeight).toBe('500');
  expect(code.tagName).toBe('CODE');
  expect(getComputedStyle(code).fontFamily).not.toBe(getComputedStyle(body).fontFamily);
});
