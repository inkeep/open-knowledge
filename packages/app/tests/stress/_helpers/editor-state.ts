import { expect, type JSHandle, type Page } from '@playwright/test';
import { repairFocusAndReadProbe, type SelectAllProbe } from './select-all-probe';

function repairFocusAndProbe(page: Page, selector: string): Promise<SelectAllProbe> {
  return page.evaluate(repairFocusAndReadProbe, selector);
}

const SETTLED_READING = {
  focus: { focusOwnedByEditor: true },
  'select-all': { viewSelection: 'covers-document' },
} as const satisfies { [S in 'focus' | 'select-all']: Partial<SelectAllProbe> };

/* UPSTREAM(@playwright/test@1.65.0): lib/matchers/expect.js invokePollMatcher returns
   { continuePolling: false } without ever calling the poll generator once the test that armed the
   poll is no longer the running test, so the barrier resolves holding whatever reading the previous
   iteration left — undefined if there was none. Neither the public expect.poll reference nor the
   upstream test suite states this, so re-verify it on a Playwright bump. */
export function abandonedPollRefusal(
  selector: string,
  stage: 'focus' | 'select-all',
  settled: SelectAllProbe | undefined,
): string | null {
  const approved =
    settled !== undefined &&
    (Object.entries(SETTLED_READING[stage]) as [keyof SelectAllProbe, unknown][]).every(
      ([field, expected]) => settled[field] === expected,
    );
  if (approved) return null;
  return `selectAllAndWaitForSelection: the ${stage} poll for "${selector}" resolved on a reading its own matcher rejects, which Playwright does only once the test that armed this barrier has stopped being the running test — the page is no longer this test's to drive, so every reading taken from here on would describe someone else's run`;
}

function refusePollIfAbandoned(
  selector: string,
  stage: 'focus' | 'select-all',
  settled: SelectAllProbe | undefined,
): asserts settled is SelectAllProbe {
  const refusal = abandonedPollRefusal(selector, stage, settled);
  if (refusal !== null) throw new Error(refusal);
}

/* Category C (select-all / focus flush) per precedent #e2e-test-conventions(condition-based-waits): the double-rAF yield this replaces
   established neither that DOM focus was committed before the key dispatch nor that select-all
   applied, so the helper could return with the view's selection in any state. */
export async function selectAllAndWaitForSelection(
  page: Page,
  selector: string,
  budgets: { focusMs?: number; selectionMs?: number } = {},
): Promise<void> {
  await page.focus(selector);
  let settled: SelectAllProbe | undefined;
  await expect
    .poll(
      async () => {
        settled = await repairFocusAndProbe(page, selector);
        return settled;
      },
      {
        message: `selectAllAndWaitForSelection: "${selector}" never took DOM focus, so ControlOrMeta+A would land outside the editor`,
        timeout: budgets.focusMs,
      },
    )
    .toMatchObject({
      ...SETTLED_READING.focus,
      matches: expect.any(Number),
      activeElement: expect.any(String),
    });

  refusePollIfAbandoned(selector, 'focus', settled);

  if (settled.docEnd === 0) {
    throw new Error(
      `selectAllAndWaitForSelection: the view behind "${selector}" holds a zero-length document, so ControlOrMeta+A leaves exactly the 0,0 reading an untouched caret leaves and no select-all is observable — assert the editor has content before taking this barrier`,
    );
  }

  let selected: SelectAllProbe | undefined;
  await expect
    .poll(
      async () => {
        await page.keyboard.press('ControlOrMeta+a');
        selected = await repairFocusAndProbe(page, selector);
        return selected;
      },
      {
        message: `selectAllAndWaitForSelection: ControlOrMeta+A left no full-document selection in the view behind "${selector}"`,
        timeout: budgets.selectionMs,
      },
    )
    .toMatchObject({
      ...SETTLED_READING['select-all'],
      focusOwnedOnEntry: expect.any(Boolean),
      matches: expect.any(Number),
      activeElement: expect.any(String),
    });

  refusePollIfAbandoned(selector, 'select-all', selected);
}

/** Category C (cursor / focus flush) per precedent #e2e-test-conventions(condition-based-waits). */
export async function focusEditor(page: Page, timeoutMs = 5_000): Promise<void> {
  await page.evaluate(() => {
    const editor = window.__activeEditor;
    if (!editor) return;
    editor.view.focus();
  });
  await page.waitForFunction(
    () => {
      const editor = window.__activeEditor;
      if (!editor) return false;
      if (!editor.view.hasFocus()) return false;
      editor.view.focus();
      return true;
    },
    null,
    { timeout: timeoutMs },
  );
}

export async function selectText(page: Page, text: string): Promise<void> {
  await page.evaluate((target) => {
    const editor = window.__activeEditor;
    if (!editor) throw new Error('selectText: window.__activeEditor not set');
    let from = -1;
    editor.state.doc.descendants((node, pos) => {
      if (from !== -1) return false;
      const nodeText = node.isText ? node.text : undefined;
      if (nodeText) {
        const idx = nodeText.indexOf(target);
        if (idx !== -1) {
          from = pos + idx;
          return false;
        }
      }
      return true;
    });
    if (from === -1) {
      throw new Error(`selectText: "${target}" not found within a single text node`);
    }
    editor
      .chain()
      .focus()
      .setTextSelection({ from, to: from + target.length })
      .run();
  }, text);
  await page.waitForFunction(
    (target) => {
      const editor = window.__activeEditor;
      if (!editor) return false;
      const { from, to } = editor.state.selection;
      return to > from && editor.state.doc.textBetween(from, to) === target;
    },
    text,
    { timeout: 5_000 },
  );
}

const CARET_BARRIER_PROBE_READ_TIMEOUT_MS = 1_000;

interface CaretBarrierReading {
  from: number;
  to: number;
  empty: boolean;
  focused: boolean;
}

type CaretBarrierProbe =
  | { unsatisfied: 'editor-handle-absent' }
  | (CaretBarrierReading & {
      unsatisfied: 'selection-not-at-caret' | 'selection-not-collapsed' | 'editor-lacks-dom-focus';
    });

interface CaretBarrierProbeWindow {
  __caretBarrierProbe?: CaretBarrierProbe;
}

type CaretBarrierProbeRead =
  | { kind: 'reading'; probe: CaretBarrierProbe }
  | { kind: 'none' }
  | { kind: 'unreadable'; why: string };

async function readCaretBarrierProbe(page: Page): Promise<CaretBarrierProbeRead> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      page
        .evaluate(() => (window as typeof window & CaretBarrierProbeWindow).__caretBarrierProbe)
        .then(
          (probe): CaretBarrierProbeRead => (probe ? { kind: 'reading', probe } : { kind: 'none' }),
        )
        .catch(
          (cause: unknown): CaretBarrierProbeRead => ({
            kind: 'unreadable',
            why: cause instanceof Error ? cause.message : String(cause),
          }),
        ),
      new Promise<CaretBarrierProbeRead>((resolve) => {
        timer = setTimeout(
          () =>
            resolve({
              kind: 'unreadable',
              why: `the read outran this helper's own ${CARET_BARRIER_PROBE_READ_TIMEOUT_MS}ms recovery budget`,
            }),
          CARET_BARRIER_PROBE_READ_TIMEOUT_MS,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export interface CaretPlacement {
  pmCaret: number;
  pmCaretTo: number;
  intendedCaret: number;
  editorOwnsDomFocus: boolean;
}

/** Category C (caret placement / focus flush) per precedent #e2e-test-conventions(condition-based-waits). */
export async function placeCaretAtEndOfText(
  page: Page,
  text: string,
  timeoutMs = 5_000,
): Promise<CaretPlacement> {
  const intendedCaret = await page.evaluate((target) => {
    (window as typeof window & CaretBarrierProbeWindow).__caretBarrierProbe = undefined;
    const editor = window.__activeEditor;
    if (!editor) throw new Error('placeCaretAtEndOfText: window.__activeEditor not set');
    let caret = -1;
    let matches = 0;
    editor.state.doc.descendants((node, pos) => {
      const nodeText = node.isText ? node.text : undefined;
      if (!nodeText) return true;
      for (let offset = nodeText.indexOf(target); offset !== -1; ) {
        matches += 1;
        if (caret === -1) caret = pos + offset + target.length;
        offset = nodeText.indexOf(target, offset + 1);
      }
      return true;
    });
    if (caret === -1) {
      throw new Error(`placeCaretAtEndOfText: "${target}" not found within a single text node`);
    }
    if (matches > 1) {
      throw new Error(
        `placeCaretAtEndOfText: "${target}" occurs ${matches} times, so the caret this places is the first occurrence and no caller can tell it from the one they meant`,
      );
    }
    editor.chain().focus().setTextSelection({ from: caret, to: caret }).run();
    return caret;
  }, text);

  let barrier: JSHandle<CaretPlacement | false>;
  try {
    barrier = await page.waitForFunction(
      (caret): CaretPlacement | false => {
        const probe = window as typeof window & CaretBarrierProbeWindow;
        const editor = window.__activeEditor;
        if (!editor) {
          probe.__caretBarrierProbe = { unsatisfied: 'editor-handle-absent' };
          return false;
        }
        const { from, to, empty } = editor.state.selection;
        const focused = editor.view.hasFocus();
        const unsatisfied =
          from !== caret
            ? 'selection-not-at-caret'
            : !empty
              ? 'selection-not-collapsed'
              : !focused
                ? 'editor-lacks-dom-focus'
                : null;
        if (unsatisfied === null) {
          return {
            pmCaret: from,
            pmCaretTo: to,
            intendedCaret: caret,
            editorOwnsDomFocus: focused,
          };
        }
        probe.__caretBarrierProbe = { unsatisfied, from, to, empty, focused };
        editor.chain().focus().setTextSelection({ from: caret, to: caret }).run();
        return false;
      },
      intendedCaret,
      { timeout: timeoutMs },
    );
  } catch (cause) {
    const read = await readCaretBarrierProbe(page);
    const reading =
      read.kind === 'reading'
        ? read.probe.unsatisfied === 'editor-handle-absent'
          ? `editor-handle-absent still unsatisfied for intended caret ${intendedCaret}; the last poll held no editor handle, so it read no selection to report`
          : `${read.probe.unsatisfied} still unsatisfied for intended caret ${intendedCaret}; the last poll read from=${read.probe.from} to=${read.probe.to} empty=${read.probe.empty} focused=${read.probe.focused}`
        : read.kind === 'none'
          ? `no poll reading recorded for intended caret ${intendedCaret}`
          : `the poll reading for intended caret ${intendedCaret} could not be read back: ${read.why}`;
    throw new Error(
      cause instanceof Error && cause.name === 'TimeoutError'
        ? `placeCaretAtEndOfText: the caret barrier gave up after ${timeoutMs}ms with ${reading}`
        : `placeCaretAtEndOfText: the caret barrier rejected before its ${timeoutMs}ms budget with ${reading}; the rejection was: ${cause instanceof Error ? cause.message : String(cause)}`,
      { cause },
    );
  }

  const read = await barrier.jsonValue().then(
    (settled) => ({ ok: true as const, settled }),
    (cause: unknown) => ({ ok: false as const, cause }),
  );
  const disposalFailure = await barrier.dispose().then(
    () => undefined,
    (reason: unknown) => reason,
  );

  if (!read.ok) {
    const disposalReport =
      disposalFailure === undefined
        ? ''
        : `; disposing the barrier handle afterwards also failed: ${disposalFailure instanceof Error ? disposalFailure.message : String(disposalFailure)}`;
    throw new Error(
      `placeCaretAtEndOfText: the caret barrier held for intended caret ${intendedCaret}, but the placement it settled on could not be read back off the barrier handle: ${read.cause instanceof Error ? read.cause.message : String(read.cause)}${disposalReport}`,
      { cause: read.cause },
    );
  }

  if (read.settled === false) {
    throw new Error(
      `placeCaretAtEndOfText: the caret barrier for intended caret ${intendedCaret} resolved on the value its own predicate returns while unsatisfied, so no placement was ever taken`,
    );
  }
  return read.settled;
}

/** Category C per precedent #e2e-test-conventions(condition-based-waits). */
/* WARN: walks `$from` ancestors, so it can never match a NodeSelection; a caller arming a
   NodeSelection needs its own predicate. */
export async function waitForPmSelectionInNode(
  page: Page,
  nodeType: string,
  timeoutMs = 5_000,
): Promise<void> {
  await page.waitForFunction(
    (expected) => {
      const editor = window.__activeEditor;
      if (!editor) return false;
      const $from = editor.state.selection.$from;
      for (let d = $from.depth; d >= 0; d--) {
        if ($from.node(d).type.name === expected) return true;
      }
      return false;
    },
    nodeType,
    { timeout: timeoutMs },
  );
}

type PmCaretEdge = 'start' | 'end';

interface PmCaretReading {
  text: string | null;
  edge: PmCaretEdge | 'inside' | 'range' | null;
}

/** Category C (cursor / focus flush) per precedent #e2e-test-conventions(condition-based-waits). */
export async function waitForPmCaretAt(
  page: Page,
  expected: { text: string; edge: PmCaretEdge },
  timeoutMs = 5_000,
): Promise<void> {
  await expect
    .poll(
      () =>
        page.evaluate((): PmCaretReading | null => {
          const editor = window.__activeEditor;
          if (!editor) return null;
          const { $from, empty } = editor.state.selection;
          if (!$from.parent.isTextblock) return { text: null, edge: null };
          const offset = $from.parentOffset;
          const edge = !empty
            ? 'range'
            : offset === 0
              ? 'start'
              : offset === $from.parent.content.size
                ? 'end'
                : 'inside';
          return { text: $from.parent.textContent, edge };
        }),
      {
        timeout: timeoutMs,
        message: `the editor's own caret never reached the ${expected.edge} of "${expected.text}", so the next key would act wherever the editor still held it`,
      },
    )
    .toEqual(expected);
}

export async function primeFullLayout(page: Page): Promise<void> {
  let lastHeight = -1;
  await expect
    .poll(
      async () => {
        const h = await page.evaluate(() => {
          const s = document.querySelector('[data-testid="editor-scroll-container"]');
          if (!(s instanceof HTMLElement)) return -1;
          s.scrollTop = s.scrollHeight;
          return s.scrollHeight;
        });
        const stable = h > 0 && h === lastHeight;
        lastHeight = h;
        return stable;
      },
      { timeout: 6_000, intervals: [150, 250, 350] },
    )
    .toBe(true);

  await expect
    .poll(
      () =>
        page.evaluate(() => {
          const s = document.querySelector('[data-testid="editor-scroll-container"]');
          if (!(s instanceof HTMLElement)) return -1;
          if (s.scrollTop !== 0) s.scrollTop = 0;
          return s.scrollTop;
        }),
      { timeout: 3_000, intervals: [100, 200] },
    )
    .toBe(0);
}
