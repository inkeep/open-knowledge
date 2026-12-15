import { act, cleanup, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { setComposerDraftDoc } from '@/components/composer-draft-store';
import {
  type AgentThreadLaunchDetail,
  subscribeToAgentThreadLaunchRequests,
} from '@/components/handoff/thread-launch-events';
import {
  attachmentChipEvidence,
  collectImageParts,
  DROP_TEST_FILE_NAME,
  makeImageFile,
} from '@/editor/composer-drop.test-helper';
import { registerAgent, reloadRegisteredAgentsFromStorage } from '@/lib/acp/registered-agents';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

const toastMessages: string[] = [];
vi.doMock('@/lib/toast', async (load) => {
  const actual = await load<typeof import('@/lib/toast')>();
  return {
    ...actual,
    toast: {
      ...actual.toast,
      show(notice: import('@/lib/toast').Notice) {
        if (typeof notice.title === 'string') toastMessages.push(notice.title);
        return actual.toast.show(notice);
      },
    },
  };
});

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
  return {
    ...actual,
    useBrain: () => ({ contentDir: '/tmp/project', pathSeparator: '/' }),
  };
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

vi.doMock('@/editor/active-editor', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/editor/active-editor')>();
  return {
    ...actual,
    getVisibleEditorForDoc: () => null,
  };
});

vi.doMock('@/components/doc-panel-events', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/doc-panel-events')>();
  return {
    ...actual,
    requestDocPanelTab: () => {},
  };
});

const { TooltipProvider } = await import('@/components/ui/tooltip');
const { CreatePromptComposer } = await import('@/components/empty-state/CreatePromptComposer');

let consoleErrorSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  installStates = {
    'claude-code': { installed: true },
    codex: { installed: true },
    cursor: { installed: true },
  };
  toastMessages.length = 0;
  dispatchCalls.length = 0;
  window.localStorage.clear();
  setComposerDraftDoc(null);
  reloadRegisteredAgentsFromStorage();
});

afterEach(() => {
  cleanup();
  consoleErrorSpy.mockRestore();
});

function dropImageOn(element: Element): void {
  const dataTransfer = new DataTransfer();
  dataTransfer.items.add(makeImageFile());
  act(() => {
    for (const type of ['dragenter', 'dragover', 'drop']) {
      element.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer }));
    }
  });
}

async function chooseCursor(): Promise<void> {
  await userEvent.click(screen.getByTestId('create-with-agent-menu'));
  await userEvent.click(await screen.findByTestId('create-agent-option-cursor'));
}

describe('the empty-state CreatePromptComposer with an in-app agent thread target', () => {
  function renderCreateComposer() {
    return renderWithI18n(
      <TooltipProvider>
        <CreatePromptComposer scenario="new-project" />
      </TooltipProvider>,
    );
  }

  test('attach then switch to a link-opened target refuses the send and keeps the image pending, never silently stripped', async () => {
    registerAgent({ source: 'registry', id: 'claude-acp', name: 'Claude Agent' });
    setComposerDraftDoc({
      type: 'doc',
      content: [
        { type: 'paragraph', content: [{ type: 'text', text: 'a wiki for the screenshot' }] },
      ],
    });
    const launches: AgentThreadLaunchDetail[] = [];
    const unsubscribe = subscribeToAgentThreadLaunchRequests((detail) => {
      launches.push(detail);
      queueMicrotask(() => detail.onSettled?.(true));
    });
    try {
      renderCreateComposer();
      const textbox = await screen.findByRole('textbox', {
        name: 'Ask an agent',
      });
      dropImageOn(textbox);
      await waitFor(() => {
        expect(attachmentChipEvidence(DROP_TEST_FILE_NAME)).not.toBeNull();
      });

      await chooseCursor();
      await userEvent.click(screen.getByTestId('create-with-agent'));

      await waitFor(() => {
        expect(toastMessages.some((text) => text.includes("doesn't accept attachments"))).toBe(
          true,
        );
      });
      expect(collectImageParts(dispatchCalls)).toEqual([]);
      expect(collectImageParts(launches)).toEqual([]);
      expect(attachmentChipEvidence(DROP_TEST_FILE_NAME)).not.toBeNull();
    } finally {
      unsubscribe();
    }
  });
});
