import type { Page } from '@playwright/test';
import { testDocumentPath } from './test-document-path.ts';

interface DeferredHostingGate {
  arm(paneId: string, documentPath: string): void;
  armRawMdxHandoff(): void;
  release(): void;
  snapshot(): {
    registered: string[];
    held: number;
    pending: number;
    rawMdxRevealObserved: boolean;
    rawMdxFocusedAtReveal: boolean;
    rawMdxPassiveEffectsFlushed: boolean;
    spaceReachedRawMdxHandoff: boolean | null;
  };
}

interface DeferredHostingGateWindow extends Window {
  __deferredHostingGate?: DeferredHostingGate;
  __REACT_DEVTOOLS_GLOBAL_HOOK__?: {
    supportsFiber: true;
    renderers: Map<number, unknown>;
    inject(renderer: unknown): number;
    onCommitFiberRoot(renderer: number, root: object): void;
    onPostCommitFiberRoot(renderer: number, root: object): void;
  };
}

export async function installDeferredHostingGate(
  page: Page,
  { watchRawMdxHandoff = false } = {},
): Promise<void> {
  await page.addInitScript(
    ({ watchRawMdxHandoff }) => {
      const testWindow = window as DeferredHostingGateWindow;
      const NativeMessageChannel = window.MessageChannel;
      const onMessageSetter = Object.getOwnPropertyDescriptor(
        MessagePort.prototype,
        'onmessage',
      )?.set;
      if (onMessageSetter === undefined)
        throw new Error('MessagePort onmessage setter is unavailable');
      const setOnMessage = onMessageSetter;
      const registered: string[] = [];
      const pending: Array<() => void> = [];
      let shouldHold: (() => boolean) | undefined;
      let held = 0;
      let rawMdxRevealRoot: object | undefined;
      let rawMdxPassiveEffectsFlushed = false;
      let rawMdxFocusedAtReveal = false;
      let spaceReachedRawMdxHandoff: boolean | null = null;

      if (watchRawMdxHandoff) {
        if (testWindow.__REACT_DEVTOOLS_GLOBAL_HOOK__ !== undefined) {
          throw new Error('A React DevTools hook already occupies the raw MDX test page');
        }
        const renderers = new Map<number, unknown>();
        testWindow.__REACT_DEVTOOLS_GLOBAL_HOOK__ = {
          supportsFiber: true,
          renderers,
          inject(renderer) {
            const id = renderers.size + 1;
            renderers.set(id, renderer);
            return id;
          },
          onCommitFiberRoot(_renderer, root) {
            if (rawMdxRevealRoot === undefined && shouldHold?.()) {
              rawMdxRevealRoot = root;
              rawMdxFocusedAtReveal =
                document.activeElement?.matches('.raw-mdx-fallback-cm .cm-content') === true;
            }
          },
          onPostCommitFiberRoot(_renderer, root) {
            if (root === rawMdxRevealRoot) rawMdxPassiveEffectsFlushed = true;
          },
        };
        document.addEventListener(
          'keydown',
          (event) => {
            if (event.isTrusted && event.code === 'Space') {
              spaceReachedRawMdxHandoff =
                rawMdxRevealRoot !== undefined &&
                pending.length > 0 &&
                (rawMdxFocusedAtReveal || !rawMdxPassiveEffectsFlushed);
            }
          },
          true,
        );
      }
      testWindow.__deferredHostingGate = {
        arm(paneId, documentPath) {
          shouldHold = () =>
            document.querySelectorAll('[data-editor-activity-mount]').length === 2 &&
            document.querySelector(
              `[data-editor-activity-mount="${paneId}"] [data-ok-activity-host="${documentPath}"]`,
            ) !== null;
        },
        armRawMdxHandoff() {
          const textarea = document.activeElement;
          if (
            !(textarea instanceof HTMLTextAreaElement) ||
            !textarea.closest('[data-raw-mdx-source-text]')
          ) {
            throw new Error('Focus the loading raw MDX textarea before arming its handoff');
          }
          shouldHold = () =>
            !textarea.isConnected && document.querySelector('.raw-mdx-fallback-cm') !== null;
        },
        release() {
          shouldHold = undefined;
          for (const resume of pending.splice(0)) resume();
        },
        snapshot() {
          return {
            registered,
            held,
            pending: pending.length,
            rawMdxRevealObserved: rawMdxRevealRoot !== undefined,
            rawMdxFocusedAtReveal,
            rawMdxPassiveEffectsFlushed,
            spaceReachedRawMdxHandoff,
          };
        },
      };
      window.MessageChannel = class extends NativeMessageChannel {
        constructor() {
          super();
          const port = this.port1;
          let handler: MessagePort['onmessage'] = null;
          Object.defineProperty(port, 'onmessage', {
            configurable: true,
            get() {
              return handler;
            },
            set(next: MessagePort['onmessage']) {
              handler = next;
              if (next === null || !next.name.startsWith('performWorkUntilDeadline')) {
                setOnMessage.call(port, next);
                return;
              }
              registered.push(next.name);
              setOnMessage.call(port, (event: MessageEvent) => {
                const resume = () => next.call(port, event);
                if (shouldHold?.()) {
                  held += 1;
                  pending.push(resume);
                } else {
                  resume();
                }
              });
            },
          });
        }
      };
    },
    { watchRawMdxHandoff },
  );
}

export async function armDeferredHostingGate(
  page: Page,
  paneId: string,
  documentPath: string,
): Promise<void> {
  await page.evaluate(
    ({ paneId, documentPath }) => {
      const testWindow = window as DeferredHostingGateWindow;
      if (testWindow.__deferredHostingGate === undefined)
        throw new Error('Deferred hosting gate is unavailable');
      testWindow.__deferredHostingGate.arm(paneId, documentPath);
    },
    { paneId, documentPath: testDocumentPath(documentPath) },
  );
}

export async function armRawMdxHandoffGate(page: Page): Promise<void> {
  await page.evaluate(() => {
    const testWindow = window as DeferredHostingGateWindow;
    if (testWindow.__deferredHostingGate === undefined)
      throw new Error('Deferred hosting gate is unavailable');
    testWindow.__deferredHostingGate.armRawMdxHandoff();
  });
}

export async function releaseDeferredHostingGate(page: Page): Promise<void> {
  await page.evaluate(() => {
    const testWindow = window as DeferredHostingGateWindow;
    if (testWindow.__deferredHostingGate === undefined)
      throw new Error('Deferred hosting gate is unavailable');
    testWindow.__deferredHostingGate.release();
  });
}

export async function deferredHostingSnapshot(page: Page) {
  return page.evaluate(() => {
    const testWindow = window as DeferredHostingGateWindow;
    if (testWindow.__deferredHostingGate === undefined)
      throw new Error('Deferred hosting gate is unavailable');
    return testWindow.__deferredHostingGate.snapshot();
  });
}
