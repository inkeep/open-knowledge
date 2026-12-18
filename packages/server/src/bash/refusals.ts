import { escapeNameForDisplay } from '@inkeep/openknowledge-core/unsafe-name-characters';
import type { StorageQuotaFigures } from '@inkeep/openknowledge-core/uploads';
import type { Bash, ExecOptions, ExecResult } from 'just-bash/browser';
import {
  isRetryableRefusal,
  REFUSAL_ERRNO,
  type RefusalCode,
} from '../mcp/brain/definitions/exec-refusals.ts';
import { clampText } from '../mcp/brain/shared/budget.ts';

export type { RefusalCode } from '../mcp/brain/definitions/exec-refusals.ts';

export interface Refusal {
  readonly code: RefusalCode;
  readonly op: string;
  readonly path: string;
  readonly retryable: boolean;
  readonly detail?: string;
  readonly storage?: StorageQuotaFigures;
}

export const NOTHING_APPLIED = 'Nothing was applied.';

export function refusedNamePreview(name: string): string {
  const preview = clampText(name, 1024);
  return preview === name ? name : `${preview}…`;
}

export function refusalOf(code: RefusalCode, op: string, path: string): Refusal {
  return { code, op, path, retryable: isRetryableRefusal(code) };
}

export class RefusalLog {
  private readonly recorded: Refusal[] = [];

  refuse(code: RefusalCode, op: string, path: string, detail?: string): Error {
    this.recorded.push({
      ...refusalOf(code, op, path),
      ...(detail === undefined ? {} : { detail }),
    });
    const errno = REFUSAL_ERRNO[code];
    return Object.assign(new Error(`${errno}: ${code}, ${op} '${escapeNameForDisplay(path)}'`), {
      code: errno,
    });
  }

  entries(): readonly Refusal[] {
    return this.recorded;
  }
}

function isFilesystemError(error: unknown): error is Error & { readonly code: string } {
  return error instanceof Error && 'code' in error && typeof error.code === 'string';
}

export async function execSettled(
  bash: Bash,
  command: string,
  options?: ExecOptions,
): Promise<ExecResult> {
  try {
    return await bash.exec(command, options);
  } catch (error) {
    // UPSTREAM(just-bash@3.6.0+aaba9741425a): a redirection catches only ENOENT and ENOTDIR, so any other filesystem error, a refused write included, rejects the whole exec instead of failing its command.
    if (!isFilesystemError(error)) throw error;
    return { stdout: '', stderr: `bash: ${error.message}\n`, exitCode: 1 };
  }
}
