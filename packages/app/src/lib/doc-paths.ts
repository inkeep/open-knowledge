import { createdFileName } from '@/lib/create-page';

export function normalizeDocPathInput(value: string): string {
  return value
    .trim()
    .replace(/^\.\/+/, '')
    .replace(/^\/+/, '');
}

export function missingTargetDialogSeed(target: string): {
  initialDir: string;
  suggestedName: string;
} {
  const normalized = normalizeDocPathInput(target);
  const slash = normalized.lastIndexOf('/');
  return {
    initialDir: slash > 0 ? normalized.slice(0, slash) : '',
    suggestedName: createdFileName(normalized.slice(slash + 1) || 'untitled'),
  };
}
