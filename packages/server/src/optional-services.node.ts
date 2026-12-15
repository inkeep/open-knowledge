import { loadMermaidWithHappyDom } from './mermaid-happy-dom.ts';
import { createMermaidFenceValidator } from './mermaid-validator.ts';

export const supportsParseWorkers = true;

export function loadNativeWatcher(): Promise<typeof import('@parcel/watcher')> {
  return import('@parcel/watcher');
}

export const validateMermaidFences = createMermaidFenceValidator(loadMermaidWithHappyDom);
