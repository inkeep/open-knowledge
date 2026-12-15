import { currentSetUpCommand, OPENKNOWLEDGE_BRAIN_MARKER } from '@inkeep/openknowledge-core';

export type MissingOpenKnowledgeConfigKind = 'openknowledge-dir' | 'config';

export function missingOpenKnowledgeConfigMessage(): string {
  return `OpenKnowledge config not found at ${OPENKNOWLEDGE_BRAIN_MARKER}. Run ${currentSetUpCommand()} to scaffold OpenKnowledge in this directory.`;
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
