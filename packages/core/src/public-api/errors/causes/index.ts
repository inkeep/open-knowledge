import type * as z from 'zod';
import { PUBLIC_API_ERROR_STATUS_MAP } from '../../error-codes.ts';
import { BRAIN_CAUSES } from './brain.ts';
import { CONTROL_PLANE_CAUSES } from './control-plane.ts';
import type { Cause, CauseDataSchema, KebabOf } from './define.ts';

export type { Cause, Retryability } from './define.ts';

import { FOLDER_SYNC_CAUSES } from './folder-sync.ts';
import { IMPORT_CAUSES } from './import.ts';
import { ROOT_CAUSES } from './root.ts';
import { SKILLS_CAUSES } from './skills.ts';
import { TRANSFER_CAUSES } from './transfer.ts';

export const CAUSE_FAMILIES = {
  root: ROOT_CAUSES,
  controlPlane: CONTROL_PLANE_CAUSES,
  brain: BRAIN_CAUSES,
  folderSync: FOLDER_SYNC_CAUSES,
  transfer: TRANSFER_CAUSES,
  import: IMPORT_CAUSES,
  skills: SKILLS_CAUSES,
} as const;

export const CAUSES = {
  ...ROOT_CAUSES,
  ...CONTROL_PLANE_CAUSES,
  ...BRAIN_CAUSES,
  ...FOLDER_SYNC_CAUSES,
  ...TRANSFER_CAUSES,
  ...IMPORT_CAUSES,
  ...SKILLS_CAUSES,
} as const;

type Causes = typeof CAUSES;

export type CauseCode = keyof Causes;

export type CauseData<Code extends CauseCode> = Causes[Code]['data'] extends CauseDataSchema
  ? z.output<Causes[Code]['data']>
  : undefined;

export type RetryableCauseCode = {
  [Code in CauseCode]: Causes[Code]['retryable'] extends true ? Code : never;
}[CauseCode];

export type RetryAfterCauseCode = {
  [Code in CauseCode]: Causes[Code]['retryable'] extends false ? never : Code;
}[CauseCode];

type StatusesOf<Map extends Readonly<Record<string, { readonly status: number }>>> = {
  readonly [Code in keyof Map]: Map[Code]['status'];
};

function statusesOf<const Map extends Readonly<Record<string, { readonly status: number }>>>(
  map: Map,
): StatusesOf<Map> {
  return Object.fromEntries(
    Object.entries(map).map(([code, cause]) => [code, cause.status]),
  ) as StatusesOf<Map>;
}

export const ERROR_STATUSES = {
  ...PUBLIC_API_ERROR_STATUS_MAP,
  ...statusesOf(CAUSES),
} as const;

export function isCauseCode(code: unknown): code is CauseCode {
  return typeof code === 'string' && Object.hasOwn(CAUSES, code);
}

export function causeOf(code: unknown): Cause | undefined {
  return isCauseCode(code) ? CAUSES[code] : undefined;
}

export function isRetryableCause(code: unknown): code is RetryableCauseCode {
  return causeOf(code)?.retryable === true;
}

export function nameOf<const Code extends CauseCode>(code: Code): KebabOf<Code> {
  return code.toLowerCase().replaceAll('_', '-') as KebabOf<Code>;
}

type ErrorItemOf<Code extends CauseCode> = Causes[Code]['data'] extends CauseDataSchema
  ? { readonly data: Causes[Code]['data'] }
  : Record<never, never>;

export type CauseErrorMap<Codes extends readonly CauseCode[]> = {
  readonly [Code in Codes[number]]: ErrorItemOf<Code>;
};

export function causes<const Codes extends readonly CauseCode[]>(
  ...codes: Codes
): CauseErrorMap<Codes> {
  return Object.fromEntries(
    codes.map((code) => {
      const { data } = CAUSES[code];
      return [code, data === undefined ? {} : { data }];
    }),
  ) as CauseErrorMap<Codes>;
}
