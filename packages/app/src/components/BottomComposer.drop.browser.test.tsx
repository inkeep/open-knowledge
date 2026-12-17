import type {
  ChatAttachmentRequest,
  ChatAttachmentResult,
  OkDesktopBridge,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { act, cleanup, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { setComposerDraftDoc } from '@/components/composer-draft-store';
import {
  type AgentThreadLaunchDetail,
  subscribeToAgentThreadLaunchRequests,
} from '@/components/handoff/thread-launch-events';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import {
  attachmentChipEvidence,
  collectImageParts,
  DROP_TEST_FILE_NAME,
  DROP_TEST_PNG_BASE64,
  dropRefusalText,
  liveRegionTexts,
  makeImageFile,
  removeAttachmentButton,
  stagedPathOf,
  stagingBridge,
} from '@/editor/composer-drop.test-helper';
import { registerAgent, reloadRegisteredAgentsFromStorage } from '@/lib/acp/registered-agents';
import { OK_SIDEBAR_DRAG_MIME } from '@/lib/sidebar-drag';
import { saveStickyAgent, terminalCliId } from '@/lib/unified-agent-store';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

vi.doMock('@/components/handoff/OpenInAgentMenuItem', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/handoff/OpenInAgentMenuItem')>();
  return {
    ...actual,
    TargetIcon: ({ id }: { id: string }) => <span data-testid={`target-icon-${id}`} />,
  };
});

let installStates: Record<string, { installed: boolean | null }> = {};
vi.doMock('@/components/handoff/useInstalledAgents', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/handoff/useInstalledAgents')>();
  return {
    ...actual,
    useInstalledAgents: () => ({ states: installStates, refresh: () => Promise.resolve() }),
  };
});

vi.doMock('@/lib/use-brain', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/use-brain')>();
  return { ...actual, useBrain: () => ({ contentDir: '/tmp/project', pathSeparator: '/' }) };
});

vi.doMock('@/hooks/use-selection-context', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/hooks/use-selection-context')>();
  return { ...actual, useSelectionContext: () => null, usePublishFrontmatterSelection: () => {} };
});

vi.doMock('@/components/PageListContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/PageListContext')>();
  return { ...actual, usePageList: () => pageListDouble() };
});

vi.doMock('@/lib/onboarding-signals', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/onboarding-signals')>();
  return { ...actual, recordOnboardingUsedAgents: () => {} };
});

const dispatchCalls: Array<{ target: string; input: unknown }> = [];
vi.doMock('@/components/handoff/useHandoffDispatch', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/handoff/useHandoffDispatch')>();
  return {
    ...actual,
    useHandoffDispatch: () => ({
      dispatch: (target: string, input: unknown) => {
        dispatchCalls.push({ target, input });
        return Promise.resolve({ ok: true });
      },
    }),
  };
});

const toastMessages: string[] = [];
vi.doMock(import('@/lib/toast'), async (load) => {
  const actual = await load();
  return {
    ...actual,
    toast: {
      ...actual.toast,
      show(notice) {
        if (typeof notice.title === 'string') toastMessages.push(notice.title);
        return actual.toast.show(notice);
      },
    },
  };
});
const { toast } = await import('@/lib/toast');

const ALL_INSTALLED: Record<string, { installed: boolean | null }> = {
  'claude-code': { installed: true },
  codex: { installed: true },
  cursor: { installed: true },
};

const DROPPED_FILE_NAME = DROP_TEST_FILE_NAME;
const INSTRUCTION = 'please describe the attached picture';

type DesktopDouble = {
  readonly [Member in keyof OkDesktopBridge]?: OkDesktopBridge[Member] extends (
    ...args: never[]
  ) => unknown
    ? OkDesktopBridge[Member]
    : Partial<OkDesktopBridge[Member]>;
};

function installDesktop(double: DesktopDouble): void {
  Object.defineProperty(window, 'okDesktop', { configurable: true, writable: true, value: double });
}

function transferOf(files: readonly File[]): DataTransfer {
  const transfer = new DataTransfer();
  for (const file of files) transfer.items.add(file);
  return transfer;
}

function dispatchDrag(
  target: Element,
  type: string,
  dataTransfer: DataTransfer,
  init: DragEventInit = {},
): DragEvent {
  const event = new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer, ...init });
  act(() => {
    target.dispatchEvent(event);
  });
  return event;
}

function dropImageOn(target: Element, file = makeImageFile()): void {
  const dataTransfer = transferOf([file]);
  for (const type of ['dragenter', 'dragover', 'drop']) dispatchDrag(target, type, dataTransfer);
}

function recordDropEffect(dataTransfer: DataTransfer): () => DataTransfer['dropEffect'] {
  let effect = dataTransfer.dropEffect;
  Object.defineProperty(dataTransfer, 'dropEffect', {
    configurable: true,
    get: () => effect,
    set: (value: DataTransfer['dropEffect']) => {
      effect = value;
    },
  });
  return () => effect;
}

function expectDragOverIsCancelled(target: Element): void {
  const dataTransfer = transferOf([makeImageFile()]);
  const dropEffect = recordDropEffect(dataTransfer);
  const event = dispatchDrag(target, 'dragover', dataTransfer);
  expect(event.defaultPrevented).toBe(true);
  expect(dropEffect()).toBe('copy');
}

function pasteOn(target: Element, clipboardData: DataTransfer): void {
  act(() => {
    target.dispatchEvent(
      new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData }),
    );
  });
}

async function pressEnterIn(input: HTMLElement): Promise<void> {
  await userEvent.click(input);
  await waitFor(() => expect(input.contains(document.activeElement)).toBe(true));
  await userEvent.keyboard('{Enter}');
}

async function renderComposer(documentPath = 'notes', { withTerminal = true } = {}) {
  const { BottomComposer } = await import('./BottomComposer');
  const { TooltipProvider } = await import('@/components/ui/tooltip');
  const { TerminalLaunchProvider } = await import('@/components/handoff/TerminalLaunchContext');
  return renderWithI18n(
    <TooltipProvider>
      <TerminalLaunchProvider
        value={
          withTerminal ? { launchInTerminal: () => {}, installedClis: { claude: true } } : null
        }
      >
        <BottomComposer documentPath={documentPath} surface="wysiwyg" />
      </TerminalLaunchProvider>
    </TooltipProvider>,
  );
}

function seedInstructionDraft() {
  setComposerDraftDoc({
    type: 'doc',
    content: [{ type: 'paragraph', content: [{ type: 'text', text: INSTRUCTION }] }],
  });
}

function getInput() {
  return screen.getByRole('textbox', { name: 'Ask AI' });
}

function visibleFeedback(): string[] {
  return [...toastMessages, ...liveRegionTexts()];
}

let launches: AgentThreadLaunchDetail[] = [];
let confirmLaunches = true;
let unsubscribeLaunches: (() => void) | null = null;
let consoleErrorSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  installStates = { ...ALL_INSTALLED };
  dispatchCalls.length = 0;
  toast.clearAll();
  toastMessages.length = 0;
  launches = [];
  confirmLaunches = true;
  unsubscribeLaunches = subscribeToAgentThreadLaunchRequests((detail) => {
    launches.push(detail);
    if (confirmLaunches) queueMicrotask(() => detail.onSettled?.(true));
  });
  window.localStorage.clear();
  setComposerDraftDoc(null);
  reloadRegisteredAgentsFromStorage();
});

afterEach(() => {
  cleanup();
  unsubscribeLaunches?.();
  consoleErrorSpy.mockRestore();
  delete window.okDesktop;
});

describe('image drop on the bottom Ask AI composer with the in-app thread target', () => {
  test('a dropped image attaches as a visible, removable chip', async () => {
    registerAgent({ source: 'registry', id: 'claude-acp', name: 'Claude Agent' });
    seedInstructionDraft();
    await renderComposer();

    dropImageOn(getInput());

    await waitFor(() => {
      expect(attachmentChipEvidence(DROPPED_FILE_NAME)).not.toBeNull();
    });

    const remove = removeAttachmentButton(DROPPED_FILE_NAME);
    expect(remove).toBeDefined();
    if (remove !== undefined) await userEvent.click(remove);
    await waitFor(() => {
      expect(attachmentChipEvidence(DROPPED_FILE_NAME)).toBeNull();
    });
  });

  test('a dropped image reaches the launched thread as an ACP image content block', async () => {
    registerAgent({ source: 'registry', id: 'claude-acp', name: 'Claude Agent' });
    seedInstructionDraft();
    await renderComposer();

    dropImageOn(getInput());
    await waitFor(() => {
      expect(attachmentChipEvidence(DROPPED_FILE_NAME)).not.toBeNull();
    });

    await userEvent.click(screen.getByTestId('ask-ai-send'));

    await waitFor(() => {
      expect(launches).toHaveLength(1);
    });
    const parts = collectImageParts(launches[0]);
    expect(parts).toContainEqual(
      expect.objectContaining({ kind: 'image', mimeType: 'image/png', data: DROP_TEST_PNG_BASE64 }),
    );

    await waitFor(() => {
      expect(attachmentChipEvidence(DROPPED_FILE_NAME)).toBeNull();
    });
  });

  test('removing the chip keeps the image out of the launch payload', async () => {
    registerAgent({ source: 'registry', id: 'claude-acp', name: 'Claude Agent' });
    seedInstructionDraft();
    await renderComposer();

    dropImageOn(getInput());
    await waitFor(() => {
      expect(attachmentChipEvidence(DROPPED_FILE_NAME)).not.toBeNull();
    });
    const remove = removeAttachmentButton(DROPPED_FILE_NAME);
    expect(remove).toBeDefined();
    if (remove !== undefined) await userEvent.click(remove);

    await userEvent.click(screen.getByTestId('ask-ai-send'));

    await waitFor(() => {
      expect(launches).toHaveLength(1);
    });
    expect(collectImageParts(launches[0])).toEqual([]);
    expect(launches[0]?.prompt).toContain(INSTRUCTION);
  });
});

describe('image drop in a note window', () => {
  test('the drop is refused by name even with the in-app thread target selected', async () => {
    installDesktop({ windowKind: 'note' });
    registerAgent({ source: 'registry', id: 'claude-acp', name: 'Claude Agent' });
    seedInstructionDraft();
    await renderComposer();

    dropImageOn(getInput());

    await waitFor(() => {
      expect(dropRefusalText()).toContain('note windows');
    });
    expect(attachmentChipEvidence(DROPPED_FILE_NAME)).toBeNull();
    expect(launches).toEqual([]);
    expect(dispatchCalls).toEqual([]);
  });
});

describe('a drop that carries no attachable file', () => {
  test('an empty file is refused by name rather than falling through to the browser', async () => {
    registerAgent({ source: 'registry', id: 'claude-acp', name: 'Claude Agent' });
    seedInstructionDraft();
    await renderComposer();

    const input = getInput();
    const empty = new File([], 'screenshots', { type: '' });
    const dropEvent = dispatchDrag(input, 'drop', transferOf([empty]));

    expect(dropEvent.defaultPrevented).toBe(true);
    await waitFor(() => {
      expect(dropRefusalText()).toContain('Folders and empty files');
    });
    expect(attachmentChipEvidence('screenshots')).toBeNull();
  });
});

describe('the composer drop surface itself', () => {
  test('dragover is cancelled with a copy drop effect so a real browser will deliver the drop', async () => {
    registerAgent({ source: 'registry', id: 'claude-acp', name: 'Claude Agent' });
    seedInstructionDraft();
    await renderComposer();

    expectDragOverIsCancelled(getInput());
  });

  test('dragover in refuse mode sets dropEffect copy (never none) so the drop event still fires', async () => {
    saveStickyAgent('cursor');
    seedInstructionDraft();
    await renderComposer();
    expect(screen.getByTestId('ask-ai-send').textContent).toContain('Cursor');

    expectDragOverIsCancelled(getInput());
  });

  test('send stays disabled while a dropped image is still being read', async () => {
    registerAgent({ source: 'registry', id: 'claude-acp', name: 'Claude Agent' });
    seedInstructionDraft();
    await renderComposer();

    dropImageOn(getInput());

    expect(screen.getByTestId('ask-ai-send')).toHaveProperty('disabled', true);
    await waitFor(() => {
      expect(attachmentChipEvidence(DROPPED_FILE_NAME)).not.toBeNull();
    });
    await waitFor(() => {
      expect(screen.getByTestId('ask-ai-send')).toHaveProperty('disabled', false);
    });
  });
});

describe('drops on the composer card outside the text box', () => {
  test('a drop on the card root attaches just like a drop on the editor', async () => {
    registerAgent({ source: 'registry', id: 'claude-acp', name: 'Claude Agent' });
    seedInstructionDraft();
    await renderComposer();

    dropImageOn(screen.getByTestId('ask-ai-composer-card'));

    await waitFor(() => {
      expect(attachmentChipEvidence(DROPPED_FILE_NAME)).not.toBeNull();
    });
  });

  test('a drop on a non-editor child of the card attaches instead of falling through', async () => {
    registerAgent({ source: 'registry', id: 'claude-acp', name: 'Claude Agent' });
    seedInstructionDraft();
    await renderComposer();

    dropImageOn(screen.getByTestId('ask-ai-send'));

    await waitFor(() => {
      expect(attachmentChipEvidence(DROPPED_FILE_NAME)).not.toBeNull();
    });
  });

  test('a card drop for a target with no attachment channel refuses visibly', async () => {
    saveStickyAgent('cursor');
    seedInstructionDraft();
    await renderComposer();

    dropImageOn(screen.getByTestId('ask-ai-composer-card'));

    await waitFor(() => {
      expect(dropRefusalText()).toContain('opens via a link');
    });
    expect(toastMessages).toEqual([]);
    expect(attachmentChipEvidence(DROPPED_FILE_NAME)).toBeNull();
  });

  test('dragover on the card is cancelled with a copy drop effect', async () => {
    registerAgent({ source: 'registry', id: 'claude-acp', name: 'Claude Agent' });
    seedInstructionDraft();
    await renderComposer();

    expectDragOverIsCancelled(screen.getByTestId('ask-ai-composer-card'));
  });
});

describe('attachments with no agent configured at all', () => {
  test('an image drop is refused with a visible reason, not silently ignored', async () => {
    installStates = {};
    seedInstructionDraft();
    await renderComposer('notes', { withTerminal: false });

    dropImageOn(getInput());

    await waitFor(() => {
      expect(dropRefusalText()).toContain(
        'No agents are set up yet — add an in-app agent in Agent connections to attach files.',
      );
    });
    expect(attachmentChipEvidence(DROPPED_FILE_NAME)).toBeNull();
  });

  test('a pasted image is refused with a visible reason, not a silent no-op', async () => {
    installStates = {};
    seedInstructionDraft();
    await renderComposer('notes', { withTerminal: false });

    pasteOn(getInput(), transferOf([makeImageFile()]));

    await waitFor(() => {
      expect(dropRefusalText()).toContain('No agents are set up yet');
    });
    expect(toastMessages).toEqual([]);
    expect(attachmentChipEvidence(DROPPED_FILE_NAME)).toBeNull();
  });
});

describe('pasting an image into the Ask AI composer', () => {
  test('a pasted image attaches for the in-app thread target', async () => {
    registerAgent({ source: 'registry', id: 'claude-acp', name: 'Claude Agent' });
    seedInstructionDraft();
    await renderComposer();

    pasteOn(getInput(), transferOf([makeImageFile()]));

    await waitFor(() => {
      expect(attachmentChipEvidence(DROPPED_FILE_NAME)).not.toBeNull();
    });
  });

  test('a pasted image is refused by name for a target with no attachment channel', async () => {
    saveStickyAgent('cursor');
    seedInstructionDraft();
    await renderComposer();

    pasteOn(getInput(), transferOf([makeImageFile()]));

    await waitFor(() => {
      expect(dropRefusalText()).toContain('opens via a link');
    });
    expect(toastMessages).toEqual([]);
    expect(attachmentChipEvidence(DROPPED_FILE_NAME)).toBeNull();
  });
});

describe('image drop followed by a target switch', () => {
  test('sending to a linkless target with an attachment pending refuses or strips visibly, never silently losing the image', async () => {
    registerAgent({ source: 'registry', id: 'claude-acp', name: 'Claude Agent' });
    seedInstructionDraft();
    await renderComposer();

    dropImageOn(getInput());
    await waitFor(() => {
      expect(attachmentChipEvidence(DROPPED_FILE_NAME)).not.toBeNull();
    });

    await userEvent.click(screen.getByTestId('ask-ai-agent-trigger'));
    await userEvent.click(await screen.findByTestId('ask-ai-agent-option-cursor'));
    await waitFor(() => {
      expect(screen.getByTestId('ask-ai-send').textContent).toContain('Cursor');
    });

    const feedbackBefore = new Set(visibleFeedback());
    await userEvent.click(screen.getByTestId('ask-ai-send'));

    await waitFor(() => {
      const fresh = visibleFeedback().filter((text) => !feedbackBefore.has(text));
      expect(fresh).not.toEqual([]);
    });
    expect(collectImageParts(launches)).toEqual([]);
    expect(collectImageParts(dispatchCalls)).toEqual([]);
  });
});

describe('image drop with a target that has no attachment channel', () => {
  test('a link-opened desktop target names the link constraint in the refusal', async () => {
    saveStickyAgent('cursor');
    seedInstructionDraft();
    await renderComposer();
    expect(screen.getByTestId('ask-ai-send').textContent).toContain('Cursor');

    dropImageOn(getInput());

    await waitFor(() => {
      expect(dropRefusalText()).toContain('opens via a link');
    });
    expect(attachmentChipEvidence(DROPPED_FILE_NAME)).toBeNull();
    expect(dispatchCalls).toEqual([]);
    expect(launches).toEqual([]);
  });

  test('a terminal CLI target names the terminal constraint in the refusal', async () => {
    saveStickyAgent(terminalCliId('claude'));
    seedInstructionDraft();
    await renderComposer();

    dropImageOn(getInput());

    await waitFor(() => {
      expect(dropRefusalText()).toContain('runs in a terminal');
    });
    expect(attachmentChipEvidence(DROPPED_FILE_NAME)).toBeNull();
    expect(dispatchCalls).toEqual([]);
    expect(launches).toEqual([]);
  });
});

describe('the attachment status live region', () => {
  test('announces the in-flight read first, then the ready count once it settles', async () => {
    registerAgent({ source: 'registry', id: 'claude-acp', name: 'Claude Agent' });
    seedInstructionDraft();
    await renderComposer();
    const region = screen.getByTestId('composer-attachment-status');
    expect(region.textContent).toBe('');

    dropImageOn(getInput());

    expect(region.textContent).toContain('Uploading');
    expect(region.textContent).not.toContain('ready to send');
    await waitFor(() => {
      expect(region.textContent).toContain('ready to send');
    });
    expect(region.textContent).not.toContain('Uploading');
  });
});

describe('the drag highlight on the composer card', () => {
  test('an accept mount lights a distinct channel and survives a dragleave bubbling from a child', async () => {
    registerAgent({ source: 'registry', id: 'claude-acp', name: 'Claude Agent' });
    seedInstructionDraft();
    await renderComposer();
    const card = screen.getByTestId('ask-ai-composer-card');
    const input = getInput();
    const dataTransfer = transferOf([makeImageFile()]);

    dispatchDrag(card, 'dragenter', dataTransfer);
    expect(card.getAttribute('data-drag-active')).toBe('accept');

    act(() => {
      input.dispatchEvent(
        new DragEvent('dragenter', { bubbles: true, cancelable: true, dataTransfer }),
      );
      card.dispatchEvent(
        new DragEvent('dragleave', {
          bubbles: true,
          cancelable: true,
          dataTransfer,
          relatedTarget: input,
        }),
      );
    });
    expect(card.getAttribute('data-drag-active')).toBe('accept');

    dispatchDrag(card, 'dragleave', dataTransfer);
    expect(card.getAttribute('data-drag-active')).toBeNull();
  });

  test('a refuse mount signals refusal during the drag instead of advertising acceptance', async () => {
    saveStickyAgent('cursor');
    seedInstructionDraft();
    await renderComposer();
    const card = screen.getByTestId('ask-ai-composer-card');

    dispatchDrag(card, 'dragenter', transferOf([makeImageFile()]));

    expect(card.getAttribute('data-drag-active')).toBe('refuse');
  });

  test('a sidebar row drag does not light the card even when it advertises Files', async () => {
    registerAgent({ source: 'registry', id: 'claude-acp', name: 'Claude Agent' });
    seedInstructionDraft();
    await renderComposer();
    const card = screen.getByTestId('ask-ai-composer-card');
    const dataTransfer = transferOf([makeImageFile()]);
    dataTransfer.setData(OK_SIDEBAR_DRAG_MIME, '{}');
    expect(Array.from(dataTransfer.types)).toEqual(
      expect.arrayContaining(['Files', OK_SIDEBAR_DRAG_MIME]),
    );

    dispatchDrag(card, 'dragenter', dataTransfer);

    expect(card.getAttribute('data-drag-active')).toBeNull();
  });
});

test('Ask AI keeps a missing-file chip after launching with ready attachments', async () => {
  installDesktop({
    getPathForFile: (file: File) => `/Downloads/${file.name}`,
    chatAttachments: stagingBridge(),
    project: {
      checkTargetExists: async ({ path }: { path: string }) =>
        path === 'gone.pdf' ? 'missing' : 'exists',
    },
  });
  registerAgent({ source: 'registry', id: 'claude-acp', name: 'Claude Agent' });
  seedInstructionDraft();
  await renderComposer();
  for (const name of ['gone.pdf', 'ready.pdf'])
    dropImageOn(getInput(), new File(['x'], name, { type: 'application/pdf' }));
  await waitFor(() => expect(attachmentChipEvidence('ready.pdf')).not.toBeNull());
  await userEvent.click(screen.getByTestId('ask-ai-send'));
  await waitFor(() => expect(launches).toHaveLength(1));
  expect(launches[0]?.attachments).toMatchObject([{ path: stagedPathOf('ready.pdf') }]);
  expect(screen.getByRole('alert').textContent).toContain('gone.pdf');
  await userEvent.click(screen.getByRole('button', { name: 'Remove gone.pdf' }));
  expect(screen.queryByRole('alert')).toBeNull();
});

test('a refused thread launch keeps the complete Ask AI draft until a later confirmed send', async () => {
  confirmLaunches = false;
  installDesktop({
    getPathForFile: (file: File) => `/Downloads/${file.name}`,
    chatAttachments: stagingBridge(),
  });
  registerAgent({ source: 'registry', id: 'claude-acp', name: 'Claude Agent' });
  seedInstructionDraft();
  await renderComposer();
  dropImageOn(getInput(), new File(['original'], 'draft.pdf', { type: 'application/pdf' }));
  await waitFor(() => expect(attachmentChipEvidence('draft.pdf')).not.toBeNull());
  await userEvent.click(screen.getByTestId('ask-ai-send'));
  await waitFor(() => expect(launches).toHaveLength(1));
  const first = launches[0];
  expect(getInput().textContent).toBe(INSTRUCTION);
  await act(async () => first?.onSettled?.(false, 'Message too large. Your draft was kept.'));
  expect(screen.getByRole('alert').textContent).toContain('Message too large');
  expect(getInput().textContent).toBe(INSTRUCTION);
  expect(attachmentChipEvidence('draft.pdf')).not.toBeNull();
  await userEvent.click(screen.getByTestId('ask-ai-send'));
  await waitFor(() => expect(launches).toHaveLength(2));
  await act(async () => launches[1]?.onSettled?.(true));
  expect(getInput().textContent).toBe('');
  expect(attachmentChipEvidence('draft.pdf')).toBeNull();
});

test('a confirmed older launch leaves newly attached files in the newer draft', async () => {
  confirmLaunches = false;
  installDesktop({
    getPathForFile: (file: File) => `/Downloads/${file.name}`,
    chatAttachments: stagingBridge(),
  });
  registerAgent({ source: 'registry', id: 'claude-acp', name: 'Claude Agent' });
  seedInstructionDraft();
  await renderComposer();
  await userEvent.click(screen.getByTestId('ask-ai-send'));
  await waitFor(() => expect(launches).toHaveLength(1));
  dropImageOn(getInput(), new File(['new bytes'], 'newer.pdf', { type: 'application/pdf' }));
  await waitFor(() => expect(attachmentChipEvidence('newer.pdf')).not.toBeNull());
  await act(async () => launches[0]?.onSettled?.(true));
  expect(attachmentChipEvidence('newer.pdf')).not.toBeNull();
  expect(getInput().textContent).toBe(INSTRUCTION);
});

test.each(['preflight', 'settlement'] as const)(
  'Ask AI admits one pending submission during %s',
  async (delay) => {
    confirmLaunches = false;
    let holdChecks = false;
    const checks: Array<(result: 'exists') => void> = [];
    installDesktop({
      getPathForFile: (file: File) => `/Downloads/${file.name}`,
      chatAttachments: stagingBridge(),
      project: {
        checkTargetExists: () =>
          holdChecks
            ? new Promise<'exists'>((resolve) => checks.push(resolve))
            : Promise.resolve('exists'),
      },
    });
    registerAgent({ source: 'custom', id: 'quick-agent', name: 'Scripted quick-agent' });
    seedInstructionDraft();
    await renderComposer();
    const input = getInput();
    dropImageOn(input, new File(['original'], 'draft.pdf', { type: 'application/pdf' }));
    await waitFor(() => expect(attachmentChipEvidence('draft.pdf')).not.toBeNull());
    const sendingStatus = screen.getByTestId('composer-submission-status');
    expect(sendingStatus.textContent).toBe('');
    try {
      holdChecks = delay === 'preflight';
      await userEvent.click(screen.getByTestId('ask-ai-send'));
      if (delay === 'preflight') await waitFor(() => expect(checks.length).toBeGreaterThan(0));
      else await waitFor(() => expect(launches).toHaveLength(1));
      expect(screen.getByText('Sending').getAttribute('role')).toBe('status');
      expect(screen.getByText('Sending')).toBe(sendingStatus);
      expect(sendingStatus.closest('button, [aria-busy="true"]')).toBeNull();
      await pressEnterIn(input);
      await act(async () => {
        holdChecks = false;
        for (const resolve of checks.splice(0)) resolve('exists');
      });
      await waitFor(() => expect(launches.length).toBeGreaterThan(0));
      await act(async () => {});
      expect(launches, 'one launch intent until actual callback settlement').toHaveLength(1);
      expect(launches[0]?.attachments).toEqual([
        expect.objectContaining({ path: stagedPathOf('draft.pdf'), name: 'draft.pdf' }),
      ]);
      expect(launches[0]?.prompt).toContain(INSTRUCTION);
      await act(async () => launches[0]?.onSettled?.(true));
      expect(getInput().textContent).toBe('');
      expect(attachmentChipEvidence('draft.pdf')).toBeNull();
    } finally {
      holdChecks = false;
      for (const resolve of checks.splice(0)) resolve('exists');
      await act(async () => {
        for (const launch of launches) launch.onSettled?.(false, 'Test refusal');
      });
    }
  },
);

test('Ask AI preserves the rich refused draft and releases ownership for an intentional retry', async () => {
  confirmLaunches = false;
  installDesktop({
    getPathForFile: (file: File) => `/Downloads/${file.name}`,
    chatAttachments: stagingBridge(),
  });
  registerAgent({ source: 'custom', id: 'quick-agent', name: 'Scripted quick-agent' });
  setComposerDraftDoc({
    type: 'doc',
    content: [
      {
        type: 'paragraph',
        content: [
          { type: 'text', text: 'Review this ' },
          {
            type: 'composerMention',
            attrs: { path: 'notes/reference.md', label: 'Reference', mentionKind: 'file' },
          },
        ],
      },
    ],
  });
  await renderComposer();
  const input = getInput();
  try {
    dropImageOn(input, new File(['original'], 'draft.pdf', { type: 'application/pdf' }));
    await waitFor(() => expect(attachmentChipEvidence('draft.pdf')).not.toBeNull());
    const before = input.innerHTML;
    expect(input.textContent).toContain('Review this');
    expect(input.querySelector('[data-composer-mention="notes/reference.md"]')).not.toBeNull();
    await userEvent.click(screen.getByTestId('ask-ai-send'));
    await waitFor(() => expect(launches).toHaveLength(1));
    const first = launches[0];
    expect(first?.attachments).toHaveLength(1);
    expect(first?.prompt).toContain('notes/reference.md');
    await act(async () => first?.onSettled?.(false, 'Draft refused'));
    expect(screen.getByRole('alert').textContent).toContain('Draft refused');
    expect(input.innerHTML).toBe(before);
    expect(attachmentChipEvidence('draft.pdf')).not.toBeNull();
    await userEvent.click(screen.getByTestId('ask-ai-send'));
    await waitFor(() => expect(launches).toHaveLength(2));
    expect(launches[1]?.prompt).toBe(first?.prompt);
    expect(launches[1]?.attachments).toEqual(first?.attachments);
    await act(async () => first?.onSettled?.(true));
    expect(input.innerHTML).toBe(before);
    await pressEnterIn(input);
    expect(launches, 'an old callback cannot release a newer pending submission').toHaveLength(2);
    await act(async () => launches[1]?.onSettled?.(true));
    expect(input.textContent).toBe('');
    expect(attachmentChipEvidence('draft.pdf')).toBeNull();
  } finally {
    await act(async () => {
      for (const launch of launches) launch.onSettled?.(false, 'Test refusal');
    });
  }
});

test.each([true, false])(
  'Ask AI keeps newer edits and attachments after settlement %s and can send the new draft',
  async (started) => {
    confirmLaunches = false;
    installDesktop({
      getPathForFile: (file: File) => `/Downloads/${file.name}`,
      chatAttachments: stagingBridge(),
    });
    registerAgent({ source: 'custom', id: 'quick-agent', name: 'Scripted quick-agent' });
    setComposerDraftDoc({
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Original draft' }] }],
    });
    await renderComposer();
    const input = getInput();
    try {
      await userEvent.click(screen.getByTestId('ask-ai-send'));
      await waitFor(() => expect(launches).toHaveLength(1));
      await userEvent.fill(input, 'Newer draft');
      dropImageOn(input, new File(['newer'], 'newer.pdf', { type: 'application/pdf' }));
      await waitFor(() => expect(attachmentChipEvidence('newer.pdf')).not.toBeNull());
      await act(async () => launches[0]?.onSettled?.(started, 'Test refusal'));
      expect(input.textContent).toBe('Newer draft');
      expect(attachmentChipEvidence('newer.pdf')).not.toBeNull();
      await userEvent.click(screen.getByTestId('ask-ai-send'));
      await waitFor(() => expect(launches).toHaveLength(2));
      expect(launches[1]?.prompt).toContain('Newer draft');
      expect(launches[1]?.attachments).toMatchObject([{ name: 'newer.pdf' }]);
      await act(async () => launches[1]?.onSettled?.(true));
      expect(input.textContent).toBe('');
    } finally {
      await act(async () => {
        for (const launch of launches) launch.onSettled?.(false, 'Test refusal');
      });
    }
  },
);

test.each(['missing', 'removed', 'unavailable'] as const)(
  'Ask AI can submit again after %s preparation',
  async (exit) => {
    confirmLaunches = false;
    let mode: 'exists' | 'missing' | 'held' | 'unavailable' = 'exists';
    const checks: Array<(result: 'exists') => void> = [];
    installDesktop({
      getPathForFile: (file: File) => `/Downloads/${file.name}`,
      chatAttachments: stagingBridge(),
      project: {
        checkTargetExists: () =>
          mode === 'held'
            ? new Promise<'exists'>((resolve) => checks.push(resolve))
            : mode === 'unavailable'
              ? Promise.reject(new Error('IPC channel closed'))
              : Promise.resolve(mode),
      },
    });
    registerAgent({ source: 'custom', id: 'quick-agent', name: 'Scripted quick-agent' });
    setComposerDraftDoc({
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Keep the instruction' }] }],
    });
    await renderComposer();
    const input = getInput();
    try {
      dropImageOn(input, new File(['original'], 'draft.pdf', { type: 'application/pdf' }));
      await waitFor(() => expect(attachmentChipEvidence('draft.pdf')).not.toBeNull());
      mode = exit === 'removed' ? 'held' : exit;
      await userEvent.click(screen.getByTestId('ask-ai-send'));
      if (exit === 'removed') {
        await waitFor(() => expect(checks.length).toBeGreaterThan(0));
        await userEvent.click(screen.getByRole('button', { name: 'Remove draft.pdf' }));
        await act(async () => {
          for (const resolve of checks.splice(0)) resolve('exists');
        });
        await waitFor(() => expect(launches).toHaveLength(1));
        expect(launches[0]?.attachments ?? []).toHaveLength(0);
        await act(async () => launches[0]?.onSettled?.(false, 'Retry this draft'));
        expect(input.textContent).toBe('Keep the instruction');
      } else {
        await waitFor(() => expect(launches).toHaveLength(1));
        if (exit === 'missing') {
          expect(screen.getByRole('alert').textContent).toContain('draft.pdf');
          expect(launches[0]?.attachments ?? []).toHaveLength(0);
        } else expect(launches[0]?.attachments).toHaveLength(1);
        await act(async () => launches[0]?.onSettled?.(false, 'Retry this draft'));
        expect(input.textContent).toBe('Keep the instruction');
      }
      const beforeRetry = launches.length;
      mode = 'exists';
      await userEvent.click(screen.getByTestId('ask-ai-send'));
      await waitFor(() => expect(launches).toHaveLength(beforeRetry + 1));
      await act(async () => launches.at(-1)?.onSettled?.(true));
      expect(input.textContent).toBe('');
    } finally {
      for (const resolve of checks.splice(0)) resolve('exists');
      await act(async () => {
        for (const launch of launches) launch.onSettled?.(false, 'Test refusal');
      });
    }
  },
);

test('Ask AI accepts a later valid draft after an empty submit attempt', async () => {
  confirmLaunches = false;
  registerAgent({ source: 'custom', id: 'quick-agent', name: 'Scripted quick-agent' });
  await renderComposer();
  const input = getInput();
  try {
    expect(input.textContent).toBe('');
    await pressEnterIn(input);
    expect(launches).toHaveLength(0);
    await userEvent.fill(input, 'A valid later draft');
    await userEvent.click(screen.getByTestId('ask-ai-send'));
    await waitFor(() => expect(launches).toHaveLength(1));
    expect(launches[0]?.prompt).toContain('A valid later draft');
    await act(async () => launches[0]?.onSettled?.(true));
    expect(input.textContent).toBe('');
  } finally {
    await act(async () => {
      for (const launch of launches) launch.onSettled?.(false, 'Test refusal');
    });
  }
});

test('Ask AI keeps its current draft until forwarded delivery is confirmed', async () => {
  confirmLaunches = false;
  installDesktop({});
  registerAgent({ source: 'custom', id: 'quick-agent', name: 'Scripted quick-agent' });
  setComposerDraftDoc({
    type: 'doc',
    content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Keep this newer draft' }] }],
  });
  await renderComposer();
  const input = getInput();
  try {
    await userEvent.click(screen.getByTestId('ask-ai-send'));
    await waitFor(() => expect(launches).toHaveLength(1));
    await act(async () => launches[0]?.onSettled?.('forwarded'));
    expect(input.textContent).toBe('Keep this newer draft');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByTestId('ask-ai-send').hasAttribute('disabled')).toBe(false);
  } finally {
    await act(async () => {
      for (const launch of launches) launch.onSettled?.(false);
    });
  }
});

test('a launch acknowledgment preserves a later file that is still staging', async () => {
  confirmLaunches = false;
  let staged: ((result: ChatAttachmentResult) => void) | undefined;
  const pendingStage: ChatAttachmentResult = {
    ok: true,
    kind: 'stage',
    path: '/private/draft/pending.pdf',
    sizeBytes: 5,
    reused: false,
  };
  installDesktop({
    getPathForFile: (file: File) =>
      file.name === 'pending.pdf' ? null : `/Downloads/${file.name}`,
    chatAttachments: {
      dispatch: (request: ChatAttachmentRequest) => {
        if (request.kind === 'create')
          return Promise.resolve({
            ok: true,
            kind: 'create',
            draftId: '00000000-0000-4000-8000-000000000001',
            directory: '/private/draft',
          });
        if (request.kind === 'stage-path')
          return Promise.resolve({
            ok: true,
            kind: 'stage',
            path: '/private/draft/first.pdf',
            sizeBytes: 5,
            reused: false,
          });
        if (request.kind !== 'stage') return Promise.resolve({ ok: true, kind: 'discard' });
        const { promise, resolve } = Promise.withResolvers<ChatAttachmentResult>();
        staged = resolve;
        return promise;
      },
    },
  });
  registerAgent({ source: 'custom', id: 'quick-agent', name: 'Scripted quick-agent' });
  setComposerDraftDoc({
    type: 'doc',
    content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Preserve this draft' }] }],
  });
  await renderComposer();
  const input = getInput();
  try {
    dropImageOn(input, new File(['first'], 'first.pdf', { type: 'application/pdf' }));
    await waitFor(() => expect(attachmentChipEvidence('first.pdf')).not.toBeNull());
    await userEvent.click(screen.getByTestId('ask-ai-send'));
    await waitFor(() => expect(launches).toHaveLength(1));
    dropImageOn(input, new File(['later'], 'pending.pdf', { type: 'application/pdf' }));
    await waitFor(() => expect(staged).toBeDefined());
    await act(async () => launches[0]?.onSettled?.(true));
    expect(input.textContent).toBe('Preserve this draft');
    await act(async () => staged?.(pendingStage));
    await waitFor(() => expect(attachmentChipEvidence('pending.pdf')).not.toBeNull());
    expect(screen.getByTestId('ask-ai-send').hasAttribute('disabled')).toBe(false);
  } finally {
    await act(async () => {
      staged?.(pendingStage);
      for (const launch of launches) launch.onSettled?.(false);
    });
  }
});

expectPageListDoublesToConform('usePageList');
