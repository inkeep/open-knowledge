import { type BrainOperationError, operationProblem } from './brain-operation-error.ts';

export function secretPathRefusalTitle(path: string): string {
  return `'${path}' names a credentials file or folder, such as .env, .envrc, id_rsa or .ssh, which stays on the computer it came from and is not stored in the brain. If this file holds no credentials, rename it and add it again.`;
}

export function secretPathProblem(path: string): BrainOperationError {
  return operationProblem(400, 'reserved-document-name', secretPathRefusalTitle(path));
}
