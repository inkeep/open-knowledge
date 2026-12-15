import { describe, expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { ConflictView } from './ConflictView';

const CRLF_PREFIX = 'alpha\r\nbravo-C\r\ncharlie\r\ndelta\r\n';

describe('ConflictView selected-side bytes', () => {
  for (const { name, base, ours, theirs, choice, expected } of [
    {
      name: 'keeps the terminated current CRLF side',
      base: `${CRLF_PREFIX}before\r\n`,
      ours: `${CRLF_PREFIX}echo\r\n`,
      theirs: `${CRLF_PREFIX}echo`,
      choice: "Use this computer's change for conflict 1",
      expected: `${CRLF_PREFIX}echo\r\n`,
    },
    {
      name: 'keeps the unterminated incoming CRLF side',
      base: `${CRLF_PREFIX}before\r\n`,
      ours: `${CRLF_PREFIX}echo\r\n`,
      theirs: `${CRLF_PREFIX}echo`,
      choice: 'Use the cloud change for conflict 1',
      expected: `${CRLF_PREFIX}echo`,
    },
    {
      name: 'keeps the unterminated current CRLF side',
      base: `${CRLF_PREFIX}before\r\n`,
      ours: `${CRLF_PREFIX}echo`,
      theirs: `${CRLF_PREFIX}echo\r\n`,
      choice: "Use this computer's change for conflict 1",
      expected: `${CRLF_PREFIX}echo`,
    },
    {
      name: 'keeps the terminated incoming CRLF side',
      base: `${CRLF_PREFIX}before\r\n`,
      ours: `${CRLF_PREFIX}echo`,
      theirs: `${CRLF_PREFIX}echo\r\n`,
      choice: 'Use the cloud change for conflict 1',
      expected: `${CRLF_PREFIX}echo\r\n`,
    },
    {
      name: 'keeps the ticket cloud side byte for byte',
      base: `${CRLF_PREFIX}echo`,
      ours: `${CRLF_PREFIX}echo-A\r\n`,
      theirs: `${CRLF_PREFIX}echo-C`,
      choice: 'Use the cloud change for conflict 1',
      expected: `${CRLF_PREFIX}echo-C`,
    },
    {
      name: 'keeps the ticket current side byte for byte',
      base: `${CRLF_PREFIX}echo`,
      ours: `${CRLF_PREFIX}echo-A\r\n`,
      theirs: `${CRLF_PREFIX}echo-C`,
      choice: "Use this computer's change for conflict 1",
      expected: `${CRLF_PREFIX}echo-A\r\n`,
    },
    {
      name: 'keeps the existing LF resolution',
      base: 'alpha\nbefore\n',
      ours: 'alpha\ncurrent\n',
      theirs: 'alpha\nincoming\n',
      choice: 'Use the cloud change for conflict 1',
      expected: 'alpha\nincoming\n',
    },
    {
      name: 'keeps an unterminated LF side exact',
      base: 'intro\n\nBASE',
      ours: 'intro\n\nOURS\n',
      theirs: 'intro\n\nTHEIRS',
      choice: 'Use the cloud change for conflict 1',
      expected: 'intro\n\nTHEIRS',
    },
    {
      name: 'keeps a nonconflicting final blank line',
      base: 'base line\ncommon tail\n',
      ours: 'current\ncommon tail\n',
      theirs: 'incoming\ncommon tail\n\n',
      choice: "Use this computer's change for conflict 1",
      expected: 'current\ncommon tail\n\n',
    },
    {
      name: 'keeps an uncontested final newline outside the conflict',
      base: 'base line\ncommon tail',
      ours: 'current\ncommon tail',
      theirs: 'incoming\ncommon tail\n',
      choice: "Use this computer's change for conflict 1",
      expected: 'current\ncommon tail\n',
    },
  ]) {
    test(name, async () => {
      let resolved: string | undefined;
      renderWithI18n(
        <div style={{ height: 600 }}>
          <ConflictView
            fileName="notes/raw.txt"
            fromCloud
            base={base}
            ours={ours}
            theirs={theirs}
            onResolve={(content) => {
              resolved = content;
            }}
          />
        </div>,
      );

      await page.getByRole('button', { name: choice, exact: true }).click();
      await page.getByRole('button', { name: 'Apply changes', exact: true }).click();

      expect(resolved).toBe(expected);
    });
  }

  const middle = 'middle1\r\nmiddle2\r\nmiddle3\r\n';
  const multiRegion = {
    base: `intro\r\nbefore\r\n${middle}before end`,
    ours: `intro\r\n${middle}current end\r\n`,
    theirs: `intro\r\nincoming\r\n${middle}incoming end`,
  };

  for (const { name, actions, expected } of [
    {
      name: 'choosing incoming in every region preserves bytes',
      actions: ['Use the cloud change for conflict 1', 'Use the cloud change for conflict 2'],
      expected: multiRegion.theirs,
    },
    {
      name: 'undo and redo retain the chosen bytes',
      actions: [
        "Use this computer's change for conflict 2",
        'Undo',
        'Use the cloud change for conflict 2',
        'Undo',
        'Redo',
        'Use the cloud change for conflict 1',
      ],
      expected: multiRegion.theirs,
    },
    {
      name: 'mixed current and incoming resolutions preserve the EOF side bytes',
      actions: ["Use this computer's change for conflict 1", 'Use the cloud change for conflict 2'],
      expected: `intro\r\n${middle}incoming end`,
    },
    {
      name: 'choosing the EOF side before the current region preserves bytes',
      actions: ['Use the cloud change for conflict 2', "Use this computer's change for conflict 1"],
      expected: `intro\r\n${middle}incoming end`,
    },
    {
      name: 'mixed resolutions restore the EOF side through undo and redo',
      actions: [
        "Use this computer's change for conflict 2",
        'Undo',
        'Use the cloud change for conflict 2',
        'Undo',
        'Redo',
        "Use this computer's change for conflict 1",
      ],
      expected: `intro\r\n${middle}incoming end`,
    },
    {
      name: 'combining an earlier region preserves the chosen EOF side bytes',
      actions: ['Combine both changes for conflict 1', 'Use the cloud change for conflict 2'],
      expected: multiRegion.theirs,
    },
    {
      name: 'combining at EOF keeps the existing newline policy',
      actions: ["Use this computer's change for conflict 1", 'Combine both changes for conflict 2'],
      expected: `intro\r\n${middle}current end\r\nincoming end\n`,
    },
  ]) {
    test(name, async () => {
      let resolved: string | undefined;
      renderWithI18n(
        <div style={{ height: 600 }}>
          <ConflictView
            {...multiRegion}
            fileName="notes/raw.txt"
            fromCloud
            onResolve={(content) => {
              resolved = content;
            }}
          />
        </div>,
      );

      for (const name of actions) {
        await page.getByRole('button', { name, exact: true }).click();
      }
      await page.getByRole('button', { name: 'Apply changes', exact: true }).click();

      expect(resolved).toBe(expected);
    });
  }

  test('keeps the unterminated current CRLF side with the original shown', async () => {
    const ours = `${CRLF_PREFIX}echo`;
    let resolved: string | undefined;
    renderWithI18n(
      <div style={{ height: 600 }}>
        <ConflictView
          fileName="notes/raw.txt"
          fromCloud
          base={`${CRLF_PREFIX}original-only\r\n`}
          ours={ours}
          theirs={`${CRLF_PREFIX}echo\r\n`}
          onResolve={(content) => {
            resolved = content;
          }}
        />
      </div>,
    );

    await page.getByRole('button', { name: 'Show original', exact: true }).click();
    await expect.element(page.getByText('original-only', { exact: true })).toBeVisible();
    await page
      .getByRole('button', { name: "Use this computer's change for conflict 1", exact: true })
      .click();
    await page.getByRole('button', { name: 'Apply changes', exact: true }).click();

    expect(resolved, JSON.stringify(resolved)).toBe(ours);
  });
});
