import { randomUUID } from 'node:crypto';
import { expect, test, waitForActiveProviderSynced } from './_helpers';

const EDITOR = '.ProseMirror:not(.composer-prosemirror)';

test('moving the caret preserves rendered block positions before the next frame', async ({
  page,
  api,
}, testInfo) => {
  const documentPath = `block-footprint-${randomUUID()}`;
  await api.seedDocs([
    { name: documentPath, markdown: '# Layout\n\nPrevious paragraph\n\nClosing paragraph\n' },
  ]);
  await page.goto(`/#/${documentPath}.md`);
  await waitForActiveProviderSynced(page);
  const previous = page.locator(EDITOR).getByText('Previous paragraph', { exact: true });
  await previous.click();
  await expect(previous).toHaveAttribute('data-ok-selection-block', '');

  const result = await page.evaluate((selector) => {
    const editor = window.__activeEditor;
    const root = document.querySelector(selector);
    if (editor === null || editor === undefined || root === null) {
      throw new Error('The active editor is unavailable');
    }
    const blocks = () => Array.from(root.querySelectorAll(':scope > .ok-chunk-wrapper'));
    const boxes = () =>
      blocks().map((block) => {
        const rect = block.getBoundingClientRect();
        return { text: block.textContent, top: rect.top, height: rect.height };
      });
    const source = blocks().find((block) => block.textContent === 'Previous paragraph');
    if (source === undefined) throw new Error('The departing paragraph is unavailable');
    const before = boxes();
    editor.commands.setTextSelection(1);
    const sourceTransitions = [];
    for (const block of blocks()) {
      for (const animation of block.getAnimations()) {
        if (
          animation instanceof CSSTransition &&
          animation.transitionProperty === 'content-visibility'
        ) {
          animation.finish();
          const effect = animation.effect;
          if (effect instanceof KeyframeEffect && effect.target === source) {
            sourceTransitions.push({
              targetIsSource: effect.target === source,
              property: animation.transitionProperty,
              playState: animation.playState,
              currentTime: animation.currentTime,
              endTime: effect.getComputedTiming().endTime,
            });
          }
        }
      }
    }
    return {
      before,
      after: boxes(),
      selection: editor.state.selection.from,
      sourceConnected: source.isConnected && root.contains(source),
      sourceTransitions,
    };
  }, EDITOR);

  await testInfo.attach('block-footprints', {
    body: JSON.stringify(result),
    contentType: 'application/json',
  });
  expect(result.sourceConnected).toBe(true);
  expect(
    result.sourceTransitions,
    'The departing source must complete its content-visibility transition',
  ).toHaveLength(1);
  for (const transition of result.sourceTransitions) {
    expect(
      transition,
      'The departing source must complete its content-visibility transition',
    ).toMatchObject({
      targetIsSource: true,
      property: 'content-visibility',
      playState: 'finished',
    });
    expect(transition.currentTime).toBe(transition.endTime);
  }
  expect(result.before.map((box) => box.text)).toEqual([
    'Layout',
    'Previous paragraph',
    'Closing paragraph',
  ]);
  expect(result.selection).toBe(1);
  expect(result.after).toEqual(result.before);
});

test('leaving a newly created block preserves its rendered footprint before the next frame', async ({
  page,
  api,
}, testInfo) => {
  const documentPath = `fresh-block-footprint-${randomUUID()}`;
  await api.seedDocs([
    { name: documentPath, markdown: '# Layout\n\nPrevious paragraph\n\nClosing paragraph\n' },
  ]);
  await page.goto(`/#/${documentPath}.md`);
  await waitForActiveProviderSynced(page);
  await page.locator(EDITOR).getByText('Previous paragraph', { exact: true }).click();

  const result = await page.evaluate((selector) => {
    const editor = window.__activeEditor;
    const root = document.querySelector(selector);
    if (editor === null || editor === undefined || root === null) {
      throw new Error('The active editor is unavailable');
    }
    let previousEnd: number | undefined;
    editor.state.doc.forEach((node, pos) => {
      if (node.textContent === 'Previous paragraph') previousEnd = pos + node.nodeSize - 1;
    });
    if (previousEnd === undefined) throw new Error('The previous paragraph is unavailable');
    const existingBlocks = new Set(root.querySelectorAll(':scope > .ok-chunk-wrapper'));
    const selected = editor.commands.setTextSelection(previousEnd);
    const split = editor.commands.splitBlock();
    const inserted = editor.commands.insertContent('Fresh paragraph');
    const selectedText = editor.state.selection.$from.parent.textContent;
    const blocks = () => Array.from(root.querySelectorAll(':scope > .ok-chunk-wrapper'));
    const boxes = () =>
      blocks().map((block) => {
        const rect = block.getBoundingClientRect();
        return { text: block.textContent, top: rect.top, height: rect.height };
      });
    const freshHeight = () => {
      const fresh = blocks().find((block) => block.textContent === 'Fresh paragraph');
      if (fresh === undefined) throw new Error('The fresh paragraph is unavailable');
      return fresh.getBoundingClientRect().height;
    };
    const fresh = blocks().find((block) => block.textContent === 'Fresh paragraph');
    if (fresh === undefined) throw new Error('The fresh paragraph is unavailable');
    const freshDomCreated = !existingBlocks.has(fresh);
    const before = boxes();
    const freshHeightBefore = freshHeight();
    editor.commands.setTextSelection(1);
    const sourceTransitions = [];
    for (const block of blocks()) {
      for (const animation of block.getAnimations()) {
        if (
          animation instanceof CSSTransition &&
          animation.transitionProperty === 'content-visibility'
        ) {
          animation.finish();
          const effect = animation.effect;
          if (effect instanceof KeyframeEffect && effect.target === fresh) {
            sourceTransitions.push({
              targetIsSource: effect.target === fresh,
              property: animation.transitionProperty,
              playState: animation.playState,
              currentTime: animation.currentTime,
              endTime: effect.getComputedTiming().endTime,
            });
          }
        }
      }
    }
    return {
      selected,
      split,
      inserted,
      selectedText,
      freshDomCreated,
      sourceConnected: fresh.isConnected && root.contains(fresh),
      sourceTransitions,
      before,
      after: boxes(),
      freshHeightBefore,
      freshHeightAfter: freshHeight(),
      selection: editor.state.selection.from,
    };
  }, EDITOR);

  await testInfo.attach('fresh-block-footprints', {
    body: JSON.stringify(result),
    contentType: 'application/json',
  });
  expect([result.selected, result.split, result.inserted]).toEqual([true, true, true]);
  expect(result.selectedText).toBe('Fresh paragraph');
  expect(result.freshDomCreated).toBe(true);
  expect(result.sourceConnected).toBe(true);
  expect(
    result.sourceTransitions,
    'The departing source must complete its content-visibility transition',
  ).toHaveLength(1);
  for (const transition of result.sourceTransitions) {
    expect(
      transition,
      'The departing source must complete its content-visibility transition',
    ).toMatchObject({
      targetIsSource: true,
      property: 'content-visibility',
      playState: 'finished',
    });
    expect(transition.currentTime).toBe(transition.endTime);
  }
  expect(result.before.map((box) => box.text)).toEqual([
    'Layout',
    'Previous paragraph',
    'Fresh paragraph',
    'Closing paragraph',
  ]);
  expect(result.selection).toBe(1);
  expect(result.freshHeightAfter).toBe(result.freshHeightBefore);
  expect(result.after).toEqual(result.before);
});

interface RemoteBlockFootprints {
  before: Array<{ top: number; height: number }>;
  after: Array<{ top: number; height: number }>;
  documentText: string[];
  departed: boolean;
  sourceConnected: boolean;
  sourceTransitions: Array<{
    targetIsSource: boolean;
    property: string;
    playState: string;
    currentTime: CSSNumberish | null;
    endTime: CSSNumberish | undefined;
  }>;
  sourceHeightBefore: number;
  sourceHeightAfter: number;
}

declare global {
  interface Window {
    __remoteBlockFootprints?: Promise<RemoteBlockFootprints>;
  }
}

test('a remote caret entering and departing a list preserves rendered block positions without visibility transitions', async ({
  page,
  api,
}, testInfo) => {
  const documentPath = `remote-block-footprint-${randomUUID()}`;
  await api.seedDocs([
    {
      name: documentPath,
      markdown: '# Layout\n\n- First item\n- Remote item\n\nClosing paragraph\n',
    },
  ]);
  const remoteTab = await page.context().newPage();
  try {
    await Promise.all([
      page.goto(`/#/${documentPath}.md`),
      remoteTab.goto(`/#/${documentPath}.md`),
    ]);
    await Promise.all([waitForActiveProviderSynced(page), waitForActiveProviderSynced(remoteTab)]);
    await page.locator(EDITOR).getByText('Closing paragraph', { exact: true }).click();
    await remoteTab.locator(EDITOR).getByText('Remote item', { exact: true }).click();
    const list = page.locator(`${EDITOR} > .ok-chunk-wrapper`).filter({ hasText: 'Remote item' });
    await expect(page.locator('.collaboration-cursor__caret')).toHaveCount(1);
    await expect
      .poll(() =>
        page.evaluate((selector) => {
          const caret = document.querySelector<HTMLElement>('.collaboration-cursor__caret');
          const listEl = Array.from(
            document.querySelectorAll<HTMLElement>(`${selector} > .ok-chunk-wrapper`),
          ).find((block) => block.textContent?.includes('Remote item'));
          if (!caret || !listEl || getComputedStyle(caret).visibility === 'hidden') return false;
          const c = caret.getBoundingClientRect();
          const l = listEl.getBoundingClientRect();
          return c.top >= l.top - 4 && c.bottom <= l.bottom + 4;
        }, EDITOR),
      )
      .toBe(true);
    expect(await list.evaluate((element) => getComputedStyle(element).contentVisibility)).toBe(
      'auto',
    );

    const before = await page.evaluate((selector) => {
      const root = document.querySelector(selector);
      if (!root) throw new Error('The editor is unavailable');
      return Array.from(root.querySelectorAll(':scope > .ok-chunk-wrapper')).map((block) => {
        const rect = block.getBoundingClientRect();
        return { top: rect.top, height: rect.height };
      });
    }, EDITOR);

    const peerSelection = await remoteTab.evaluate(() => {
      const editor = window.__activeEditor;
      if (editor === null || editor === undefined)
        throw new Error('The peer editor is unavailable');
      const moved = editor.commands.setTextSelection(1);
      return { moved, block: editor.state.selection.$from.index(0) };
    });
    expect(peerSelection).toEqual({ moved: true, block: 0 });
    await expect
      .poll(() =>
        page.evaluate((selector) => {
          const caret = document.querySelector<HTMLElement>('.collaboration-cursor__caret');
          const heading = document.querySelector<HTMLElement>(`${selector} > .ok-chunk-wrapper`);
          if (!caret || !heading) return false;
          const c = caret.getBoundingClientRect();
          const h = heading.getBoundingClientRect();
          return c.top >= h.top - 4 && c.bottom <= h.bottom + 4;
        }, EDITOR),
      )
      .toBe(true);

    const after = await page.evaluate((selector) => {
      const root = document.querySelector(selector);
      if (!root) throw new Error('The editor is unavailable');
      return Array.from(root.querySelectorAll(':scope > .ok-chunk-wrapper')).map((block) => {
        const rect = block.getBoundingClientRect();
        return {
          top: rect.top,
          height: rect.height,
          cvTransitions: block
            .getAnimations()
            .filter(
              (a) => a instanceof CSSTransition && a.transitionProperty === 'content-visibility',
            ).length,
        };
      });
    }, EDITOR);

    await testInfo.attach('remote-block-footprints', {
      body: JSON.stringify({ before, after }),
      contentType: 'application/json',
    });
    expect(after.map(({ top, height }) => ({ top, height }))).toEqual(before);
    expect(after.every((box) => box.cvTransitions === 0)).toBe(true);
  } finally {
    await remoteTab.close();
  }
});

test('remote Enter and heading conversion do not briefly lock new blocks at the 80px fallback (PRD-13211)', async ({
  page,
  api,
}) => {
  const documentPath = `remote-fresh-block-${randomUUID()}`;
  const markdown = [
    '# Title',
    '',
    'Paragraph to split remotely.',
    '',
    'Anchor paragraph below.',
    '',
    'Bottom paragraph.',
    '',
  ].join('\n');
  await api.seedDocs([{ name: documentPath, markdown }]);
  const remoteTab = await page.context().newPage();
  try {
    await Promise.all([
      page.goto(`/#/${documentPath}.md`),
      remoteTab.goto(`/#/${documentPath}.md`),
    ]);
    await Promise.all([waitForActiveProviderSynced(page), waitForActiveProviderSynced(remoteTab)]);
    await expect(page.locator(EDITOR)).toContainText('Bottom paragraph.');
    await page.locator(EDITOR).getByText('Bottom paragraph.', { exact: true }).click();

    await page.evaluate((selector) => {
      const root = document.querySelector<HTMLElement>(selector);
      if (!root) throw new Error('The editor is unavailable');
      const anchor = Array.from(
        root.querySelectorAll<HTMLElement>(':scope > .ok-chunk-wrapper'),
      ).find((el) => el.textContent?.includes('Anchor paragraph below.'));
      if (!anchor) throw new Error('Anchor paragraph unavailable');
      const frames: Array<{ anchorTop: number; lockedCount: number }> = [];
      let lastTop = -1;
      let running = true;
      const sample = () => {
        if (!running) return;
        const anchorTop = Math.round(anchor.getBoundingClientRect().top * 100) / 100;
        const lockedCount = Array.from(
          root.querySelectorAll<HTMLElement>(':scope > .ok-chunk-wrapper'),
        ).filter((block) => Math.abs(block.getBoundingClientRect().height - 80) < 0.5).length;
        if (Math.abs(anchorTop - lastTop) > 0.5 || lockedCount > 0) {
          frames.push({ anchorTop, lockedCount });
          lastTop = anchorTop;
        }
        requestAnimationFrame(sample);
      };
      requestAnimationFrame(sample);
      (window as unknown as Record<string, unknown>).__stopFreshBlockProbe = () => {
        running = false;
        return frames;
      };
    }, EDITOR);

    await remoteTab
      .locator(EDITOR)
      .getByText('Paragraph to split remotely.', { exact: true })
      .click();
    await remoteTab.keyboard.press('End');
    await remoteTab.keyboard.press('Enter');
    await expect(page.locator(`${EDITOR} > .ok-chunk-wrapper`)).toHaveCount(5);
    await remoteTab.keyboard.type('## New Section');
    await expect(page.locator(`${EDITOR} > h2`)).toHaveText('New Section');
    await remoteTab.keyboard.press('Enter');
    await remoteTab.keyboard.type('After heading');
    await expect(page.locator(EDITOR)).toContainText('After heading');
    await expect(page.locator(`${EDITOR} > [data-ok-fresh-block]`)).toHaveCount(0);

    const frames = await page.evaluate(() => {
      const stop = (
        window as unknown as Record<string, () => Array<{ anchorTop: number; lockedCount: number }>>
      ).__stopFreshBlockProbe;
      return stop();
    });
    expect(frames.length).toBeGreaterThan(1);
    for (const frame of frames) {
      expect(frame.lockedCount).toBe(0);
    }
    for (let i = 1; i < frames.length; i++) {
      const current = frames[i];
      const previous = frames[i - 1];
      if (!current || !previous) continue;
      expect(current.anchorTop).toBeGreaterThanOrEqual(previous.anchorTop - 0.5);
    }
  } finally {
    await remoteTab.close();
  }
});

for (const { order, editFirst } of [
  { order: 'after', editFirst: false },
  { order: 'before', editFirst: true },
]) {
  test(`a remote document edit ${order} local caret departure preserves unchanged block footprints through transition completion`, async ({
    page,
    api,
  }, testInfo) => {
    const documentPath = `remote-edit-footprint-${randomUUID()}`;
    const initialText = [
      'Layout',
      'Departing paragraph',
      'Following paragraph',
      'Closing paragraph',
      'Peer paragraph',
    ];
    await api.seedDocs([
      {
        name: documentPath,
        markdown:
          '# Layout\n\nDeparting paragraph\n\nFollowing paragraph\n\nClosing paragraph\n\nPeer paragraph\n',
      },
    ]);
    const remoteTab = await page.context().newPage();
    try {
      await Promise.all([
        page.goto(`/#/${documentPath}.md`),
        remoteTab.goto(`/#/${documentPath}.md`),
      ]);
      await Promise.all([
        waitForActiveProviderSynced(page),
        waitForActiveProviderSynced(remoteTab),
      ]);
      await remoteTab.locator(EDITOR).getByText('Peer paragraph', { exact: true }).click();
      const source = page.locator(EDITOR).getByText('Departing paragraph', { exact: true });
      await source.click();
      await expect(source).toHaveAttribute('data-ok-selection-block', '');
      await expect(page.locator('.collaboration-cursor__caret')).toHaveCount(1);
      await Promise.all(
        [page, remoteTab].map(async (participant) => {
          await expect
            .poll(() =>
              participant.evaluate(() => {
                const editor = window.__activeEditor;
                if (editor === null || editor === undefined) return null;
                const text: string[] = [];
                editor.state.doc.forEach((node) => {
                  text.push(node.textContent);
                });
                return text;
              }),
            )
            .toEqual(initialText);
          await participant.evaluate(async () => {
            await document.fonts.ready;
            await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
          });
        }),
      );

      const capture = await page.evaluateHandle(
        ({ selector, editFirst }) => {
          const editor = window.__activeEditor;
          const provider = window.__activeProvider;
          const root = document.querySelector<HTMLElement>(selector);
          if (editor === null || editor === undefined || provider === null || root === null) {
            throw new Error('The receiving editor or connection is unavailable');
          }
          const blocks = () =>
            Array.from(root.querySelectorAll<HTMLElement>(':scope > .ok-chunk-wrapper'));
          const source = blocks()[1];
          if (source === undefined) throw new Error('The departing block is unavailable');
          const boxes = () =>
            blocks()
              .slice(1, 4)
              .map((block) => {
                const rect = block.getBoundingClientRect();
                return {
                  text: block.textContent,
                  x: rect.x,
                  y: rect.y,
                  top: rect.top,
                  bottom: rect.bottom,
                  left: rect.left,
                  right: rect.right,
                  width: rect.width,
                  height: rect.height,
                };
              });
          const sourceState = () => ({
            connected: source.isConnected && root.contains(source),
            sameElement: blocks()[1] === source,
            selected: source.hasAttribute('data-ok-selection-block'),
            selectedText: editor.state.selection.$from.parent.textContent,
            contentVisibility: getComputedStyle(source).contentVisibility,
            reservation: getComputedStyle(source).getPropertyValue('--ok-cv-h'),
          });
          const before = boxes();
          const initial = {
            source: sourceState(),
            providerSynced: provider.isSynced,
            documentName: provider.configuration.name,
            clientId: provider.document.clientID,
          };
          const events: string[] = [];
          let transition: CSSTransition | undefined;
          const transitionState = (animation: CSSTransition) => {
            const effect = animation.effect;
            if (!(effect instanceof KeyframeEffect)) {
              throw new Error('The source transition has no keyframe effect');
            }
            return {
              targetIsSource: effect.target === source,
              property: animation.transitionProperty,
              currentTime: animation.currentTime,
              endTime: effect.getComputedTiming().endTime,
              playState: animation.playState,
              pending: animation.pending,
            };
          };
          const depart = () => {
            const moved = editor.commands.setTextSelection(1);
            void getComputedStyle(source).contentVisibility;
            for (const animation of source.getAnimations()) {
              if (
                animation instanceof CSSTransition &&
                animation.transitionProperty === 'content-visibility' &&
                animation.effect instanceof KeyframeEffect &&
                animation.effect.target === source
              ) {
                transition = animation;
                break;
              }
            }
            if (transition === undefined) {
              throw new Error('The departing source has no content-visibility transition');
            }
            transition.pause();
            transition.currentTime = 0;
            events.push('local-caret-departed');
            return { moved, source: sourceState(), transition: transitionState(transition) };
          };
          let departure: ReturnType<typeof depart> | undefined;
          const finishCapture = (transaction: import('@tiptap/pm/state').Transaction) => {
            const ranges: Array<{
              oldStart: number;
              oldEnd: number;
              newStart: number;
              newEnd: number;
            }> = [];
            for (const step of transaction.steps) {
              step.getMap().forEach((oldStart, oldEnd, newStart, newEnd) => {
                ranges.push({ oldStart, oldEnd, newStart, newEnd });
              });
            }
            const documentText: string[] = [];
            editor.state.doc.forEach((node) => {
              documentText.push(node.textContent);
            });
            const received = {
              source: sourceState(),
              transition: transition === undefined ? null : transitionState(transition),
              providerSynced: provider.isSynced,
              documentText,
              oldDocumentSize: transaction.before.content.size,
              newDocumentSize: transaction.doc.content.size,
              ranges,
            };
            events.push('peer-document-edit-received');
            if (editFirst) departure = depart();
            if (departure === undefined || transition === undefined) {
              throw new Error('The local departure did not establish a held transition');
            }
            const held = transitionState(transition);
            const beforeFinish = boxes();
            transition.finish();
            const after = boxes();
            const completed = transitionState(transition);
            const finalSource = sourceState();
            events.push('source-transition-finished');
            return {
              before,
              beforeFinish,
              after,
              initial,
              departure,
              received,
              held,
              completed,
              finalSource,
              events,
            };
          };
          const deferred = Promise.withResolvers<ReturnType<typeof finishCapture>>();
          const onTransaction = ({
            transaction,
          }: {
            transaction: import('@tiptap/pm/state').Transaction;
          }) => {
            if (
              !transaction.docChanged ||
              !transaction.doc.textContent.includes('Peer paragraph edited')
            ) {
              return;
            }
            editor.off('transaction', onTransaction);
            try {
              deferred.resolve(finishCapture(transaction));
            } catch (error) {
              deferred.reject(error);
            }
          };
          editor.on('transaction', onTransaction);
          if (!editFirst) departure = depart();
          return { initial, result: deferred.promise };
        },
        { selector: EDITOR, editFirst },
      );
      try {
        const initial = await capture.evaluate(({ initial }) => initial);
        expect(initial.documentName).toBe(`${documentPath}.md`);
        expect(initial.providerSynced).toBe(true);
        expect(initial.source).toMatchObject({
          connected: true,
          sameElement: true,
          selected: true,
          selectedText: 'Departing paragraph',
          contentVisibility: 'visible',
        });
        const peerEdit = await remoteTab.evaluate(() => {
          const editor = window.__activeEditor;
          const provider = window.__activeProvider;
          if (editor === null || editor === undefined || provider === null) {
            throw new Error('The peer editor or connection is unavailable');
          }
          let end: number | undefined;
          editor.state.doc.forEach((node, pos) => {
            if (node.textContent === 'Peer paragraph') end = pos + node.nodeSize - 1;
          });
          if (end === undefined) throw new Error('The peer paragraph is unavailable');
          const inserted = editor.commands.insertContentAt(end, ' edited');
          const documentText: string[] = [];
          editor.state.doc.forEach((node) => {
            documentText.push(node.textContent);
          });
          return {
            inserted,
            documentText,
            documentName: provider.configuration.name,
            providerSynced: provider.isSynced,
            clientId: provider.document.clientID,
          };
        });
        const result = await capture.evaluate(({ result }) => result);
        await testInfo.attach('remote-document-edit-footprints', {
          body: JSON.stringify({ order, peerEdit, ...result }),
          contentType: 'application/json',
        });
        expect(peerEdit.inserted).toBe(true);
        expect(peerEdit.documentName).toBe(`${documentPath}.md`);
        expect(peerEdit.providerSynced).toBe(true);
        expect(peerEdit.clientId).not.toBe(initial.clientId);
        expect(peerEdit.documentText).toEqual([
          ...initialText.slice(0, 4),
          'Peer paragraph edited',
        ]);
        expect(result.received.documentText).toEqual(peerEdit.documentText);
        expect(result.received.providerSynced).toBe(true);
        expect(result.received.source).toMatchObject({ connected: true, sameElement: true });
        expect(result.received.source.selected).toBe(editFirst);
        expect(
          result.received.ranges.some(
            (range) =>
              range.oldStart === 0 &&
              range.oldEnd === result.received.oldDocumentSize &&
              range.newStart === 0 &&
              range.newEnd === result.received.newDocumentSize,
          ),
        ).toBe(true);
        expect(result.events).toEqual(
          editFirst
            ? ['peer-document-edit-received', 'local-caret-departed', 'source-transition-finished']
            : ['local-caret-departed', 'peer-document-edit-received', 'source-transition-finished'],
        );
        expect(result.departure.moved).toBe(true);
        expect(result.departure.source).toMatchObject({
          connected: true,
          sameElement: true,
          selected: false,
          selectedText: 'Layout',
          contentVisibility: 'visible',
        });
        for (const held of [result.departure.transition, result.held]) {
          expect(held).toMatchObject({
            targetIsSource: true,
            property: 'content-visibility',
            currentTime: 0,
            playState: 'paused',
          });
        }
        expect(result.completed).toMatchObject({ targetIsSource: true, playState: 'finished' });
        expect(result.completed.currentTime).toBe(result.completed.endTime);
        expect(result.finalSource).toMatchObject({
          connected: true,
          sameElement: true,
          selected: false,
          contentVisibility: 'auto',
        });
        expect(result.before.map((box) => box.text)).toEqual(initialText.slice(1, 4));
        for (const box of result.before) {
          expect(box.width).toBeGreaterThan(0);
          expect(box.height).toBeGreaterThan(0);
        }
        expect(result.beforeFinish).toEqual(result.before);
        expect(result.after).toEqual(result.before);
      } finally {
        await capture.dispose();
      }
    } finally {
      await remoteTab.close();
    }
  });
}
