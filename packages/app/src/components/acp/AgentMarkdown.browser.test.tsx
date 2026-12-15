import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { BaseToaster } from '@/components/ui/base-toast';
import { shownNotices, waitForToastRemovals } from '@/components/ui/base-toast.test-helper';
import { documentIndexOf } from '@/editor/document-index';
import type { Brain } from '@/lib/brain-paths';
import { hashFromAssetPath } from '@/lib/doc-hash';
import { toast } from '@/lib/toast';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { AgentMarkdown } from './AgentMarkdown';
import { setChatFileLinkScope } from './chat-file-links';
import { buildDocPathResolver, setDocPathResolver } from './doc-path-links';
import { DocPathResolverReadyContext } from './doc-path-links-context';

const workspace: Brain = { contentDir: '/Users/sam/wine-notes', pathSeparator: '/' };
const documentIndex = documentIndexOf(
  new Map([
    ['wineries/atwater-vineyards.md', storedDocumentPath('wineries/atwater-vineyards.md')],
    ['tasting-log.md', storedDocumentPath('tasting-log.md')],
  ]),
  true,
);

function renderReply(text: string, width?: number) {
  const resolver = buildDocPathResolver({ workspace, documentIndex });
  setDocPathResolver(resolver);
  return renderWithI18n(
    <DocPathResolverReadyContext value={resolver !== null}>
      <div data-testid="message" style={width === undefined ? undefined : { width }}>
        <AgentMarkdown text={text} />
      </div>
    </DocPathResolverReadyContext>,
  );
}

afterEach(async () => {
  toast.clearAll();
  await waitForToastRemovals();
  cleanup();
  setDocPathResolver(null);
  setChatFileLinkScope(null);
});

function desktopReveals(
  answer: { ok: true; outcome: 'revealed' } | { ok: false; reason: 'not-found' },
) {
  const revealed: string[] = [];
  const shown: string[] = [];
  vi.stubGlobal('okDesktop', {
    shell: {
      revealExternal: async (path: string) => {
        revealed.push(path);
        return answer;
      },
      revealAsset: async (relPath: string) => {
        shown.push(relPath);
        return { ok: true };
      },
    },
  });
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  return { revealed, shown };
}

function startWithoutHash(): void {
  window.location.hash = '';
  onTestFinished(() => {
    window.location.hash = '';
  });
}

async function renderedEquation(container: HTMLElement): Promise<HTMLElement> {
  return vi.waitFor(
    () => {
      const found = container.querySelector<HTMLElement>('.katex-display .katex-html');
      if (found === null) throw new Error('no equation yet');
      return found;
    },
    { timeout: 5_000 },
  );
}

test('a click and a middle click on a mail link in a reply hand its address to the desktop bridge', () => {
  const opened: string[] = [];
  vi.stubGlobal('okDesktop', {
    shell: {
      openExternal: async (url: string) => {
        opened.push(url);
      },
    },
  });
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  renderReply('Write to [the team](mailto:team@example.com).');
  const link = screen.getByRole('link', { name: 'the team' });

  expect(fireEvent.click(link)).toBe(false);
  expect(
    fireEvent(link, new MouseEvent('auxclick', { button: 1, bubbles: true, cancelable: true })),
  ).toBe(false);
  expect(opened).toEqual(['mailto:team@example.com', 'mailto:team@example.com']);
});

test('a click on a JetBrains file link in a reply hands its address to the desktop bridge instead of showing it blocked', () => {
  const opened: string[] = [];
  vi.stubGlobal('okDesktop', {
    shell: {
      openExternal: async (url: string) => {
        opened.push(url);
      },
    },
  });
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  const toolboxLink =
    'jetbrains://php-storm/navigate/reference?project=example-project&path=src%2FExample.php';
  renderReply(`[Open Example.php in PhpStorm](${toolboxLink})`);
  const link = screen.getByRole('link', { name: 'Open Example.php in PhpStorm' });

  expect(fireEvent.click(link)).toBe(false);
  expect(opened).toEqual([toolboxLink]);
  expect(screen.getByTestId('message').textContent).not.toContain('[blocked]');
});

test('a click on a file path outside the brain asks the desktop app to show it in its folder', () => {
  const { revealed } = desktopReveals({ ok: true, outcome: 'revealed' });
  const path = '/Users/sam/.openknowledge-cloud/uploads/draft-1/Pizza.pdf';
  renderReply(`I saved the slides as a PDF: [${path}](${path})`);

  expect(fireEvent.click(screen.getByRole('link', { name: path }))).toBe(false);
  expect(revealed).toEqual([path]);
});

test('a double-click on a file path asks the desktop app only once', () => {
  const { revealed } = desktopReveals({ ok: true, outcome: 'revealed' });
  renderReply('[the draft](/Users/sam/Downloads/draft.pdf)');
  const link = screen.getByRole('link', { name: 'the draft' });

  fireEvent.click(link, { detail: 1 });
  expect(fireEvent.click(link, { detail: 2 })).toBe(false);

  expect(revealed).toEqual(['/Users/sam/Downloads/draft.pdf']);
});

test('a middle double-click on a file path asks the desktop app only once', () => {
  const { revealed } = desktopReveals({ ok: true, outcome: 'revealed' });
  renderReply('[the draft](/Users/sam/Downloads/draft.pdf)');
  const link = screen.getByRole('link', { name: 'the draft' });
  const middleClick = (detail: number) =>
    fireEvent(
      link,
      new MouseEvent('auxclick', { button: 1, detail, bubbles: true, cancelable: true }),
    );

  middleClick(1);
  expect(middleClick(2)).toBe(false);

  expect(revealed).toEqual(['/Users/sam/Downloads/draft.pdf']);
});

test('a click on a listed file inside the brain opens it in the app', () => {
  startWithoutHash();
  const { revealed } = desktopReveals({ ok: true, outcome: 'revealed' });
  setChatFileLinkScope({
    workspace,
    isListedFile: (relPath) => relPath === 'labels/atwater-2019.png',
  });
  renderReply('Here is [the label](/Users/sam/wine-notes/labels/atwater-2019.png).');

  expect(fireEvent.click(screen.getByRole('link', { name: 'the label' }))).toBe(false);
  expect(window.location.hash).toBe(hashFromAssetPath('labels/atwater-2019.png'));
  expect(revealed).toEqual([]);
});

test('a listed file the reply names relative to the brain opens it in the app', () => {
  startWithoutHash();
  desktopReveals({ ok: true, outcome: 'revealed' });
  setChatFileLinkScope({
    workspace,
    isListedFile: (relPath) => relPath === 'labels/atwater-2019.png',
  });
  renderReply('Here is the [label scan](./labels/atwater-2019.png).');

  expect(fireEvent.click(screen.getByRole('link', { name: 'label scan' }))).toBe(false);
  expect(window.location.hash).toBe(hashFromAssetPath('labels/atwater-2019.png'));
});

test('a click on a brain file the brain does not list shows it in its folder', () => {
  const { revealed, shown } = desktopReveals({ ok: true, outcome: 'revealed' });
  setChatFileLinkScope({ workspace, isListedFile: () => false });
  renderReply('[the export](/Users/sam/wine-notes/exports/2026.csv)');

  expect(fireEvent.click(screen.getByRole('link', { name: 'the export' }))).toBe(false);
  expect(shown).toEqual(['exports/2026.csv']);
  expect(revealed).toEqual([]);
});

test('a file path the desktop app cannot find says so instead of doing nothing', async () => {
  desktopReveals({ ok: false, reason: 'not-found' });
  renderWithI18n(<BaseToaster />);
  renderReply('[the draft](/Users/sam/Downloads/draft.pdf)');

  fireEvent.click(screen.getByRole('link', { name: 'the draft' }));

  await waitFor(() =>
    expect(shownNotices()).toEqual([
      { type: 'error', title: "Couldn't find draft.pdf.", description: null },
    ]),
  );
});

test.each([
  ['a Markdown link', '[Install the plugin](jetbrains://idea/plugin?id=com.example.plugin)'],
  [
    'an HTML link',
    '<a href="jetbrains://idea/plugin?id=com.example.plugin">Install the plugin</a>',
  ],
])('%s to a JetBrains action other than opening a file stays blocked', (_form, reply) => {
  renderReply(reply);

  expect(screen.queryByRole('link', { name: /Install the plugin/ })).toBeNull();
  expect(screen.getByTestId('message').textContent).toContain('[blocked]');
});

test('links the agent wrote relative to the page it edited open those pages in the app', () => {
  renderReply(
    'Updated [Atwater Vineyards](../wineries/atwater-vineyards.md) and the [tasting log](../tasting-log.md).',
  );

  expect(screen.getByRole('link', { name: 'Atwater Vineyards' }).getAttribute('href')).toBe(
    '#/wineries/atwater-vineyards.md',
  );
  expect(screen.getByRole('link', { name: 'tasting log' }).getAttribute('href')).toBe(
    '#/tasting-log.md',
  );
});

test('a link to a markdown file no page matches reads as plain text, not a link that does nothing', () => {
  const { container } = renderReply(
    'See [their notes](/Users/other/notes/x.md) and [the old draft](../drafts/missing.md#intro).',
  );

  expect(screen.queryByRole('link')).toBeNull();
  expect(container.textContent).toBe('See their notes and the old draft.');
});

test('a link to a file that is not a page stays a link', () => {
  renderReply('Here is the [label scan](./labels/atwater-2019.png).');

  expect(screen.getByRole('link', { name: 'label scan' }).getAttribute('href')).toBe(
    '/labels/atwater-2019.png',
  );
});

test('a web link still opens outside the app, even when it ends in .md', () => {
  renderReply('Read the [guide](https://example.com/guide.md).');

  const link = screen.getByRole('link', { name: 'guide' });
  expect(link.getAttribute('href')).toBe('https://example.com/guide.md');
  expect(link.getAttribute('target')).toBe('_blank');
});

test('a qualified GitHub reference links to its issue in a new context, but not inside code or a bare number', () => {
  const { container } = renderReply(
    'Fixes inkeep/agents-private#4971, not `inkeep/agents-private#1` or #12.',
  );

  const link = screen.getByRole('link', { name: 'inkeep/agents-private#4971' });
  expect(link.getAttribute('href')).toBe('https://github.com/inkeep/agents-private/issues/4971');
  expect(link.getAttribute('target')).toBe('_blank');
  expect(container.querySelectorAll('a')).toHaveLength(1);
});

test('display math the agent wrote renders as an equation', async () => {
  const { container } = renderReply(
    'The variance is\n\n$$\n\\sigma^2 = \\frac{1}{n}\\sum_i (x_i - \\mu)^2\n$$',
  );

  await vi.waitFor(
    () => expect(container.querySelector('.katex-display .katex-html')).not.toBeNull(),
    { timeout: 5_000 },
  );
  expect(container.textContent).not.toContain('$$');
});

test('double-dollar math inside a sentence renders inline', async () => {
  const { container } = renderReply('The area is $$\\pi r^2$$ for a circle.');

  await vi.waitFor(() => expect(container.querySelector('p .katex .katex-html')).not.toBeNull(), {
    timeout: 5_000,
  });
  expect(container.querySelector('.katex-display')).toBeNull();
});

test('a lone double dollar sign in prose stays text beside a rendered equation', async () => {
  const { container } = renderReply('$$\nx^2\n$$\n\nIn bash, $$ expands to the PID of the shell.');

  await renderedEquation(container);
  expect(container.querySelectorAll('.katex')).toHaveLength(1);
  expect(container.textContent).toContain('In bash, $$ expands to the PID of the shell.');
});

test.each([
  ['closing $$ glued to the last line', '$$\n\\begin{aligned}\na &= 1\n\\end{aligned}$$'],
  ['opening $$ glued to the first line', '$$\\begin{aligned}\na &= 1\n\\end{aligned}\n$$'],
])('an equation with its %s still renders, and the reply goes on as Markdown', async (_, math) => {
  const { container } = renderReply(`${math}\n\nThen **bold** text.`);

  await renderedEquation(container);
  expect(container.querySelector('[data-streamdown="strong"]')?.textContent).toBe('bold');
  expect(container.textContent).not.toContain('$$');
});

test('a line that starts with $$ and never closes stays text, and the rest of the reply still renders', async () => {
  const { container } = renderReply('$$\nx^2\n$$\n\n$$ is the shell PID.\n\nThen **bold** text.');

  await renderedEquation(container);
  expect(container.querySelectorAll('.katex')).toHaveLength(1);
  expect(container.textContent).toContain('$$ is the shell PID.');
  expect(container.querySelector('[data-streamdown="strong"]')?.textContent).toBe('bold');
});

test('a $$ prose line above a code block leaves the block as written, and the reply goes on', async () => {
  const { container } = renderReply(
    '$$\nx^2\n$$\n\n$$ is the shell PID.\n```sh\necho $$\n$$\n```\n\nThen **bold** text.',
  );

  await renderedEquation(container);
  expect(container.querySelectorAll('.katex')).toHaveLength(1);
  await vi.waitFor(() => expect(container.querySelector('pre')?.innerText).toBe('echo $$\n$$'), {
    timeout: 5_000,
  });
  expect(container.querySelector('[data-streamdown="strong"]')?.textContent).toBe('bold');
});

test('math pushed out of its message by a negative kern cannot paint over what is beside it', async () => {
  const { innerWidth, innerHeight } = window;
  onTestFinished(() => page.viewport(innerWidth, innerHeight));
  await page.viewport(800, 400);
  const { container, getByTestId } = renderWithI18n(
    <div data-testid="message" style={{ marginLeft: 500, width: 240 }}>
      <AgentMarkdown text="Shifted $$\kern{-20em}X$$ here." />
    </div>,
  );

  const glyph = await vi.waitFor(
    () => {
      const found = [...container.querySelectorAll<HTMLElement>('.katex-html *')].find(
        (element) => element.childElementCount === 0 && element.textContent === 'X',
      );
      if (found === undefined) throw new Error('no equation yet');
      return found;
    },
    { timeout: 5_000 },
  );
  const rect = glyph.getBoundingClientRect();
  expect(rect.right).toBeLessThan(getByTestId('message').getBoundingClientRect().left);
  expect(rect.left).toBeGreaterThan(0);
  const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
  expect(hit).not.toBeNull();
  expect(hit?.closest('.katex')).toBeNull();
});

test('an equation wider than the message scrolls inside its own block', async () => {
  const { container, getByTestId } = renderReply(
    `$$\n${Array.from({ length: 30 }, (_, index) => `x_{${index}}`).join(' + ')}\n$$`,
    240,
  );

  const display = await vi.waitFor(
    () => {
      const found = container.querySelector<HTMLElement>('.katex-display');
      if (found === null) throw new Error('no equation yet');
      return found;
    },
    { timeout: 5_000 },
  );
  expect(getComputedStyle(display).overflowX).toBe('auto');
  expect(display.scrollWidth).toBeGreaterThan(display.clientWidth);
  const message = getByTestId('message');
  expect(message.scrollWidth).toBe(message.clientWidth);
});

test('a huge size written in an equation is capped', async () => {
  const { container } = renderReply('$$\n\\rule{100000em}{1em}\n$$');

  const display = await vi.waitFor(
    () => {
      const found = container.querySelector<HTMLElement>('.katex-display');
      if (found === null) throw new Error('no equation yet');
      return found;
    },
    { timeout: 5_000 },
  );
  expect(display.scrollWidth).toBeLessThan(1000);
});

test('dollar amounts stay plain text beside a rendered equation', async () => {
  const { container } = renderReply('$$\nx^2\n$$\n\nIt costs $5 today and $10 tomorrow.');

  await renderedEquation(container);
  expect(container.querySelectorAll('.katex')).toHaveLength(1);
  expect(container.textContent).toContain('It costs $5 today and $10 tomorrow.');
});
