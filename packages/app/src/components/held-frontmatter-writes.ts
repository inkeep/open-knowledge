import type { HocuspocusProvider } from '@hocuspocus/provider';
import { bindFrontmatterDoc } from '@inkeep/openknowledge-core/bridge';
import type { FrontmatterValidationError } from '@inkeep/openknowledge-core/frontmatter/errors';
import {
  type FrontmatterPatch,
  type FrontmatterValue,
  frontmatterValuesEqual,
} from '@inkeep/openknowledge-core/frontmatter/schema';
import { withPreviewTabPromotion } from '@/editor/preview-tab-promotion';

export interface HeldFrontmatterWrites {
  readonly properties: Readonly<Record<string, FrontmatterValue>>;
  readonly drafts: readonly { readonly name: string; readonly value: FrontmatterValue }[];
}

export type HeldFrontmatterWriteOutcome =
  | { readonly ok: true; readonly namesTaken: readonly string[] }
  | { readonly ok: false; readonly error: FrontmatterValidationError };

function withHeldEntries(current: FrontmatterValue, held: FrontmatterValue): FrontmatterValue {
  if (!Array.isArray(held)) return current;
  const existing = Array.isArray(current) ? current : [current];
  const added = held.filter(
    (entry) => !existing.some((present) => frontmatterValuesEqual(present, entry)),
  );
  return [...existing, ...added];
}

export function writeHeldFrontmatter(
  provider: HocuspocusProvider,
  held: HeldFrontmatterWrites,
): HeldFrontmatterWriteOutcome {
  const documentPath = provider.configuration.name ?? '';
  const binding = withPreviewTabPromotion(bindFrontmatterDoc(provider), documentPath);
  const written = binding.current().map;
  const patch: FrontmatterPatch = {};
  for (const [key, value] of Object.entries(held.properties)) {
    const current = written[key];
    patch[key] = current === undefined ? value : withHeldEntries(current, value);
  }
  const namesTaken: string[] = [];
  for (const draft of held.drafts) {
    if (Object.hasOwn(written, draft.name) || Object.hasOwn(patch, draft.name))
      namesTaken.push(draft.name);
    else patch[draft.name] = draft.value;
  }
  const result = binding.patch(patch);
  binding.dispose();
  if (!result.ok) {
    console.warn('[PropertyPanel] held property write failed:', {
      documentPath,
      keys: Object.keys(patch),
      error: result.error,
    });
    return { ok: false, error: result.error };
  }
  if (namesTaken.length > 0)
    console.warn('[PropertyPanel] held property not written, name taken meanwhile:', {
      documentPath,
      keys: namesTaken,
    });
  return { ok: true, namesTaken };
}
