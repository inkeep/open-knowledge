import {
  createMermaidFenceValidator,
  type MermaidModule,
  readyMermaid,
} from './mermaid-validator.ts';

export const supportsParseWorkers = false;

export async function loadNativeWatcher(): Promise<never> {
  throw new Error('Native filesystem watching is unavailable in the Durable Object runtime.');
}

export const validateMermaidFences = createMermaidFenceValidator(async () =>
  readyMermaid((await import('mermaid')).default as MermaidModule),
);
