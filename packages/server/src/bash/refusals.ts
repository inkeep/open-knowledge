import { escapeNameForDisplay } from '@inkeep/openknowledge-core/unsafe-name-characters';
import type { StorageQuotaFigures } from '@inkeep/openknowledge-core/uploads';
import type { Bash, ExecOptions, ExecResult } from 'just-bash/browser';
import {
  isRetryableRefusal,
  REFUSAL_ERRNO,
  type RefusalCode,
} from '../mcp/brain/definitions/exec-refusals.ts';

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

const NAME_PREVIEW_BYTES = 1024;
const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

export function refusedNamePreview(name: string, kind: 'path' | 'component'): string {
  let bytes = 0;
  for (const { segment, index } of graphemes.segment(name.slice(0, NAME_PREVIEW_BYTES + 1))) {
    const text = kind === 'component' ? JSON.stringify(segment).slice(1, -1) : segment;
    bytes += Buffer.byteLength(escapeNameForDisplay(text));
    if (bytes > NAME_PREVIEW_BYTES) return `${name.slice(0, index)}…`;
  }
  return name;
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
    // UPSTREAM(just-bash@3.6.0+9242e5af2196): a redirection catches only ENOENT and ENOTDIR, so any other filesystem error, a refused write included, rejects the whole exec instead of failing its command, unless the call already hit a limit, when exec resolves with status 1 and that limit.
    if (!isFilesystemError(error)) throw error;
    return { stdout: '', stderr: `bash: ${error.message}\n`, exitCode: 1 };
  }
}
