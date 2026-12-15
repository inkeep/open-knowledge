import type { ShellRouter } from '../router';

// precedent #project-scope-as-one-unit app-wide: the page's one router, made once at the window's start.
let windowRouter: ShellRouter | null = null;

export function holdDesktopWindowRouter(router: ShellRouter): void {
  windowRouter = router;
}

export function desktopWindowRouter(): ShellRouter {
  if (windowRouter === null) throw new Error('This page started no desktop window router.');
  return windowRouter;
}
