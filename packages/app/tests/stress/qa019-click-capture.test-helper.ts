import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Locator } from '@playwright/test';
import { E2E_PAGE_MODULES_SOURCE } from '../../src/build/prebuilt-dev-contract.ts';
import type * as PageModules from '../../src/test-utils/e2e-page-modules.ts';
import { test as base, servedModuleUrl } from './_helpers';

interface QA019ClickCapture {
  arm(chip: Locator, label: string): Promise<void>;
}

export const test = base.extend<{ qa019Capture: QA019ClickCapture }>({
  qa019Capture: [
    async ({ page }, use, info) => {
      const path = info.outputPath('qa019-click-capture.jsonl');
      const prefix = 'QA019-CLICK-CAPTURE ';
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, '');
      const receive = (message: { text(): string }) => {
        const text = message.text();
        if (text.startsWith(prefix)) appendFileSync(path, `${text.slice(prefix.length)}\n`);
      };
      page.on('console', receive);
      try {
        await use({
          async arm(chip, label) {
            await chip.evaluate(
              async (armedChip, { moduleUrl, label, prefix }) => {
                const cache: typeof PageModules = await import(moduleUrl);
                const controllerKey = '__qa019ClickCaptureController';
                const previousController: unknown = Reflect.get(window, controllerKey);
                if (previousController instanceof AbortController) previousController.abort();
                const controller = new AbortController();
                Reflect.set(window, controllerKey, controller);
                const identities = new WeakMap<Node, number>();
                let nextIdentity = 0;
                let sequence = 0;
                const describe = (target: EventTarget | null) => {
                  if (!(target instanceof Element)) return { kind: String(target) };
                  let identity = identities.get(target);
                  if (identity === undefined) {
                    identity = ++nextIdentity;
                    identities.set(target, identity);
                  }
                  const rect = target.getBoundingClientRect();
                  return {
                    identity,
                    tag: target.tagName,
                    id: target.id,
                    nodeId: target.getAttribute('data-node-id'),
                    target: target.getAttribute('data-target'),
                    resolution: target.getAttribute('data-resolution-state'),
                    connected: target.isConnected,
                    rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
                  };
                };
                const interactionNode = (chip: Element) => {
                  const nodeId: unknown = Reflect.get(chip, '__qa019ActiveInteractionNode');
                  return typeof nodeId === 'string' || nodeId === null
                    ? { available: true, nodeId }
                    : { available: false };
                };
                const state = () => {
                  const snapshot = cache.getPageListCache();
                  return {
                    hash: window.location.hash,
                    armedChip: describe(armedChip),
                    armedInteractionNode: interactionNode(armedChip),
                    liveChips: [
                      ...document.querySelectorAll(
                        '.ProseMirror:not(.composer-prosemirror) [data-wiki-link]',
                      ),
                    ].map((chip) => ({
                      ...describe(chip),
                      visible: chip.checkVisibility(),
                      activeInteractionNode: interactionNode(chip),
                    })),
                    propPanels: [...document.querySelectorAll('[data-ok-prop-panel]')].map(
                      (panel) => ({
                        ...describe(panel),
                        visible: panel.checkVisibility({
                          checkOpacity: true,
                          checkVisibilityCSS: true,
                        }),
                      }),
                    ),
                    effectivePageListCache:
                      snapshot === null
                        ? null
                        : { pages: [...snapshot.pages], scope: snapshot.scope ?? null },
                    refreshGeneration: cache.pageListRefreshGeneration(),
                    inFlightAttempt: cache.pageListRefreshInFlightAttempt(),
                  };
                };
                const emit = (detail: unknown) => {
                  console.debug(
                    `${prefix}${JSON.stringify({
                      label,
                      sequence: ++sequence,
                      timeOrigin: performance.timeOrigin,
                      now: performance.now(),
                      detail,
                    })}`,
                  );
                };
                for (const type of [
                  'pointerdown',
                  'mousedown',
                  'pointerup',
                  'mouseup',
                  'click',
                  'auxclick',
                  'pointercancel',
                ]) {
                  for (const capture of [true, false]) {
                    window.addEventListener(
                      type,
                      (event) => {
                        const mouse = event instanceof MouseEvent;
                        emit({
                          type: event.type,
                          phase: capture ? 'capture' : 'bubble',
                          eventTimeStamp: event.timeStamp,
                          trusted: event.isTrusted,
                          defaultPrevented: event.defaultPrevented,
                          target: describe(event.target),
                          path: event.composedPath().map(describe),
                          point: mouse
                            ? {
                                x: event.clientX,
                                y: event.clientY,
                                button: event.button,
                                buttons: event.buttons,
                              }
                            : null,
                          hit: mouse
                            ? describe(document.elementFromPoint(event.clientX, event.clientY))
                            : null,
                          state: state(),
                        });
                      },
                      { capture, passive: true, signal: controller.signal },
                    );
                  }
                }
                emit({ type: 'armed', state: state() });
              },
              { moduleUrl: servedModuleUrl(E2E_PAGE_MODULES_SOURCE), label, prefix },
            );
          },
        });
      } finally {
        page.off('console', receive);
        await info.attach('qa019-click-capture', {
          body: readFileSync(path),
          contentType: 'application/x-ndjson',
        });
      }
    },
    { auto: true },
  ],
});
