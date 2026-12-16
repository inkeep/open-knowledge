import { currentSetUpCommand } from '@inkeep/openknowledge-core';

export type MissingOpenKnowledgeConfigKind = 'openknowledge-dir' | 'config';

export function missingOpenKnowledgeConfigMessage(): string {
  return `No OpenKnowledge brain found. Run ${currentSetUpCommand()} to set up a brain in this directory.`;
}

export class MissingOpenKnowledgeConfigError extends Error {
  readonly kind: MissingOpenKnowledgeConfigKind;
  readonly projectDir: string;
  constructor(
    kind: MissingOpenKnowledgeConfigKind,
    brainDir: string,
    options?: { cause?: unknown },
  ) {
    super(missingOpenKnowledgeConfigMessage(), options);
    this.name = 'MissingOpenKnowledgeConfigError';
    this.kind = kind;
    this.projectDir = brainDir;
  }
}
