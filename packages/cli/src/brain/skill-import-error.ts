import type { ErrorName } from '@inkeep/openknowledge-core/public-api';
export class SkillImportError extends Error {
  readonly code: ErrorName;
  constructor(code: ErrorName, message: string) {
    super(message);
    this.code = code;
  }
}
