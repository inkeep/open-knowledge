import {
  type BugReportSendToastContext,
  showBugReportSendToast,
} from '@/components/BugReportSendToast';
import {
  type BugReportSendManager,
  type BugReportSendOperation,
  bugReportSendManager,
} from '@/lib/bug-report-send-manager';
import type { OkDesktopBridge } from '@/lib/desktop-bridge-types';

interface RenderedLayout {
  readonly status: BugReportSendOperation['status'];
  readonly requestSeq: number;
}

export interface InstallBugReportSendToastsOptions {
  readonly manager?: BugReportSendManager;
  readonly bridge?: OkDesktopBridge;
}

let attachedToSingleton = false;

export function installBugReportSendToasts(
  options: InstallBugReportSendToastsOptions = {},
): () => void {
  const manager = options.manager ?? bugReportSendManager;
  if (manager === bugReportSendManager) {
    if (attachedToSingleton) return () => {};
    attachedToSingleton = true;
  }
  const bridge = options.bridge;
  const rendered = new Map<string, RenderedLayout>();
  const context: BugReportSendToastContext = {
    manager,
    platform: bridge?.platform,
    actions: {
      retry: (operationId) => {
        manager.retryBugReportSend(operationId);
      },
      openExternal: (url) => {
        void bridge?.shell.openExternal(url);
      },
      revealInFileManager: (zipPath) => {
        void bridge?.shell.showItemInFolder(zipPath);
      },
    },
  };

  const unsubscribe = manager.subscribe(() => {
    for (const operation of manager.getSnapshot()) {
      const shown = rendered.get(operation.operationId);
      if (
        shown !== undefined &&
        shown.status === operation.status &&
        shown.requestSeq === operation.requestSeq
      ) {
        continue;
      }
      showBugReportSendToast(operation, context);
      rendered.set(operation.operationId, {
        status: operation.status,
        requestSeq: operation.requestSeq,
      });
    }
  });

  return () => {
    unsubscribe();
    if (manager === bugReportSendManager) attachedToSingleton = false;
  };
}
