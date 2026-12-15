import {
  type FrontmatterValidationError,
  fieldErrorsFromError,
} from '@inkeep/openknowledge-core/frontmatter/errors';
import { t } from '@lingui/core/macro';

export function heldForEditsNotice(): string {
  return t`This property is added as soon as your latest edits reach the brain.`;
}

export function keepsUnsavedInput(error: FrontmatterValidationError): boolean {
  return error.code === 'WRITE_ERROR' && error.reason === 'change_not_verified';
}

export function describeWriteError(
  error: Extract<FrontmatterValidationError, { code: 'WRITE_ERROR' }>,
): string {
  if (error.reason === 'reorder_changes_values') {
    return t`This move would change the value of a property`;
  }
  if (error.reason === 'change_not_verified') {
    return t`This change cannot be checked here. Copy what you typed, then make the change in source mode.`;
  }
  return error.detail;
}

export function describeError(
  error: FrontmatterValidationError,
  key: string,
  fallback: string,
): string {
  switch (error.code) {
    case 'WRITE_ERROR':
      return describeWriteError(error);
    case 'NOT_SYNCED':
      return heldForEditsNotice();
    case 'SCHEMA_INVALID': {
      const fieldErrors = fieldErrorsFromError(error);
      if (fieldErrors[key]) return fieldErrors[key];
      return error.issues[0]?.message ?? fallback;
    }
  }
}
