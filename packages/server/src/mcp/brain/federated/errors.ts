import type { ToolError } from '../shared/schemas.ts';

export class FederatedBrainError extends Error {
  readonly detail: ToolError;
  constructor(detail: ToolError) {
    super(detail.message);
    this.name = 'FederatedProjectError';
    this.detail = detail;
  }
}
