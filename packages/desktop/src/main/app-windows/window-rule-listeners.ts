import { APP_SHELL_ORIGIN } from '@inkeep/openknowledge-core';
import type { OkAssetOpenAttempt } from '@inkeep/openknowledge-core/desktop-bridge';
import type { HandlerDetails } from 'electron';
import {
  decideWindowRequest,
  type NavigationDecision,
  type NewWindowDecision,
  type RegisteredWindow,
} from '../window-rule.ts';

export interface LocalServerShown {
  readonly origin: string;
  readonly folder: string | null;
}

export interface WindowShows {
  readonly localServer: LocalServerShown | null;
}

export interface InitiatingFrameLike {
  readonly origin: string;
  readonly parent: unknown;
}

interface NavigationEventLike {
  readonly url: string;
  readonly initiator?: InitiatingFrameLike | null;
  preventDefault(): void;
}

export interface NewWindowDetails {
  readonly url: string;
  readonly disposition: HandlerDetails['disposition'];
}

export interface HandOffSource {
  readonly webContentsId: number;
}

export interface WindowRuleContents {
  readonly id: number;
  on(event: 'will-navigate', listener: (event: NavigationEventLike) => void): void;
  setWindowOpenHandler(handler: (details: NewWindowDetails) => { action: 'deny' }): void;
  getURL(): string;
  executeJavaScript(code: string): Promise<unknown>;
}

export interface WindowRuleLog {
  warn(data: Record<string, unknown>, message: string): void;
}

export interface WindowRuleDeps {
  readonly shows: (webContentsId: number) => WindowShows | undefined;
  readonly openFile: (folder: string, relPath: string) => Promise<OkAssetOpenAttempt>;
  readonly handToSystem: (url: string, from: HandOffSource) => Promise<void>;
  readonly log: WindowRuleLog;
}

type RequestEvent = 'navigation' | 'new-window';

export function addressForLog(url: string): string {
  const parsed = URL.parse(url);
  if (parsed === null) return 'unparsable';
  return parsed.origin === 'null' ? parsed.protocol : parsed.origin;
}

function registeredWindow(shows: WindowShows | undefined): RegisteredWindow | undefined {
  if (shows === undefined) return undefined;
  return { localServerOrigin: shows.localServer?.origin ?? null };
}

function startedByAppPage(initiator: InitiatingFrameLike | null | undefined): boolean {
  return (
    initiator !== undefined &&
    initiator !== null &&
    initiator.parent === null &&
    initiator.origin === APP_SHELL_ORIGIN
  );
}

function moveWithinScript(fragment: string): string {
  return `window.location.hash = ${JSON.stringify(fragment)};`;
}

export function attachWindowRule(contents: WindowRuleContents, deps: WindowRuleDeps): void {
  function openLocalFile(folder: string, relPath: string): void {
    void deps.openFile(folder, relPath).then(
      (result) => {
        if (!result.ok) {
          deps.log.warn(
            { event: 'window-rule-open-file-refused', reason: result.reason },
            'a file the window rule handed to the system was not opened',
          );
        }
      },
      (err: unknown) => {
        deps.log.warn(
          { event: 'window-rule-open-file-failed', err },
          'a file the window rule handed to the system could not be opened',
        );
      },
    );
  }

  function handToSystem(url: string): void {
    void deps.handToSystem(url, { webContentsId: contents.id }).catch((err: unknown) => {
      deps.log.warn(
        { event: 'window-rule-hand-off-failed', target: addressForLog(url), err },
        'an address the window rule handed to the system was not opened',
      );
    });
  }

  function moveWithin(fragment: string): void {
    void contents.executeJavaScript(moveWithinScript(fragment)).catch((err: unknown) => {
      deps.log.warn(
        { event: 'window-rule-move-within-failed', err },
        'a route the window rule kept in the window could not be moved to',
      );
    });
  }

  function carryOut(
    decision: NavigationDecision | NewWindowDecision,
    url: string,
    shows: WindowShows | undefined,
    request: RequestEvent,
  ): void {
    switch (decision.kind) {
      case 'proceed':
        return;
      case 'open-file': {
        const folder = shows?.localServer?.folder ?? null;
        if (folder === null) {
          deps.log.warn(
            { event: 'window-rule-open-file-no-folder' },
            'a file the window rule would hand to the system has no folder on this computer',
          );
          return;
        }
        openLocalFile(folder, decision.relPath);
        return;
      }
      case 'move-within':
        moveWithin(decision.fragment);
        return;
      case 'hand-to-system':
        handToSystem(url);
        return;
      case 'refuse':
        deps.log.warn(
          {
            event: 'window-rule-refused',
            request,
            reason: decision.reason,
            target: addressForLog(url),
          },
          'the window rule refused a request',
        );
        return;
      default: {
        const unhandled: never = decision;
        throw new Error(
          `the window rule returned an unknown decision: ${JSON.stringify(unhandled)}`,
        );
      }
    }
  }

  contents.on('will-navigate', (event) => {
    const shows = deps.shows(contents.id);
    const decision = decideWindowRequest(registeredWindow(shows), {
      event: 'navigation',
      url: event.url,
      startedByAppPage: startedByAppPage(event.initiator),
    });
    if (decision.kind === 'proceed') return;
    event.preventDefault();
    carryOut(decision, event.url, shows, 'navigation');
  });

  contents.setWindowOpenHandler((details) => {
    const shows = deps.shows(contents.id);
    const decision = decideWindowRequest(registeredWindow(shows), {
      event: 'new-window',
      url: details.url,
      windowUrl: contents.getURL(),
    });
    carryOut(decision, details.url, shows, 'new-window');
    return { action: 'deny' };
  });
}
