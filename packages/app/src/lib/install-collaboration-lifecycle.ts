import { type CollaborationLifecycle, getCollaborationLifecycle } from './collaboration-lifecycle';

interface WindowLike {
  addEventListener(type: string, listener: () => void): void;
  removeEventListener(type: string, listener: () => void): void;
}

interface DocumentLike {
  readonly hidden: boolean;
  addEventListener(type: string, listener: () => void): void;
  removeEventListener(type: string, listener: () => void): void;
}

export interface InstallCollaborationLifecycleOptions {
  lifecycle?: CollaborationLifecycle;
  windowObj?: WindowLike;
  documentObj?: DocumentLike;
}

export function installCollaborationLifecycle(
  options: InstallCollaborationLifecycleOptions = {},
): (() => void) | undefined {
  const windowObj = options.windowObj ?? (typeof window === 'undefined' ? undefined : window);
  const documentObj =
    options.documentObj ?? (typeof document === 'undefined' ? undefined : document);
  if (!windowObj || !documentObj) return undefined;
  const lifecycle = options.lifecycle ?? getCollaborationLifecycle();
  const setVisibility = () => lifecycle.setHidden(documentObj.hidden);
  const suspend = () => lifecycle.suspendNow();
  const resumeWhenVisible = () => {
    lifecycle.setHidden(documentObj.hidden);
    if (!documentObj.hidden) lifecycle.resume();
  };

  setVisibility();
  documentObj.addEventListener('visibilitychange', setVisibility);
  windowObj.addEventListener('pagehide', suspend);
  documentObj.addEventListener('freeze', suspend);
  windowObj.addEventListener('pageshow', resumeWhenVisible);
  documentObj.addEventListener('resume', resumeWhenVisible);
  windowObj.addEventListener('online', resumeWhenVisible);

  return () => {
    documentObj.removeEventListener('visibilitychange', setVisibility);
    windowObj.removeEventListener('pagehide', suspend);
    documentObj.removeEventListener('freeze', suspend);
    windowObj.removeEventListener('pageshow', resumeWhenVisible);
    documentObj.removeEventListener('resume', resumeWhenVisible);
    windowObj.removeEventListener('online', resumeWhenVisible);
  };
}
