import type { NoteWindowEntryPoint } from '@inkeep/openknowledge-core/desktop-bridge';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { t } from '@lingui/core/macro';
import { toast } from '@/lib/toast';
import '@/lib/desktop-bridge-types';

export async function openDocInNoteWindow(
  path: DocumentPath,
  entryPoint: NoteWindowEntryPoint,
): Promise<void> {
  const bridge = typeof window !== 'undefined' ? window.okDesktop : undefined;
  if (!bridge) return;

  try {
    const result = await bridge.noteWindow.open(path, entryPoint);
    if (result.ok) return;
    toast.show({ title: t`Could not open this document in a new window.`, tone: 'error' });
  } catch {
    toast.show({ title: t`Could not open this document in a new window.`, tone: 'error' });
  }
}
