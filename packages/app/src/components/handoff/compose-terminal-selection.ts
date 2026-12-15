import { type BrainReadRoute, composeSelectionPrompt } from '@inkeep/openknowledge-core/handoff';
import { docNameToRelativePath } from '@/lib/brain-paths';

export function composeTerminalSelectionPaste(
  docName: string,
  selectionMarkdown: string,
  route?: BrainReadRoute,
): string {
  return composeSelectionPrompt({
    relativePath: docNameToRelativePath(docName),
    instruction: '',
    selectionMarkdown,
    target: 'claude-code',
    ...(route === undefined ? {} : { route }),
  });
}
