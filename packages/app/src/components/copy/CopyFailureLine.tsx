import { ManualCopyInstruction } from './copy-trigger';
import type { CopyAction } from './use-copy';

export function CopyFailureLine({ action }: { readonly action: CopyAction }) {
  if (action.state.phase !== 'failed' || !action.selects) return null;
  return (
    <p aria-hidden="true" className="text-1sm leading-snug text-destructive">
      <ManualCopyInstruction />
    </p>
  );
}
