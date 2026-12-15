import { commands } from 'vitest/browser';

declare module 'vitest/browser' {
  interface BrowserCommands {
    parkPointerOutsideViewport: () => Promise<void>;
  }
}

await commands.parkPointerOutsideViewport();
