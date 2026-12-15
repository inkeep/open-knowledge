import { type BrainReadRoute, composeSelectionPrompt } from '@inkeep/openknowledge-core/handoff';

export function composeTerminalSelectionPaste(
  docName: string,
  selectionMarkdown: string,
  route?: BrainReadRoute,
): string {
  return composeSelectionPrompt({
    relativePath: docName,
    instruction: '',
    selectionMarkdown,
    target: 'claude-code',
    ...(route === undefined ? {} : { route }),
  });
}
