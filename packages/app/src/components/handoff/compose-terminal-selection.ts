import { type BrainReadRoute, composeSelectionPrompt } from '@inkeep/openknowledge-core/handoff';

export function composeTerminalSelectionPaste(
  documentPath: string,
  selectionMarkdown: string,
  route?: BrainReadRoute,
): string {
  return composeSelectionPrompt({
    relativePath: documentPath,
    instruction: '',
    selectionMarkdown,
    target: 'claude-code',
    ...(route === undefined ? {} : { route }),
  });
}
