import { parseStructuredConsoleMessage } from '@inkeep/openknowledge-core/logging/renderer-log';

export function structuredConsoleLines(spy: {
  readonly mock: { readonly calls: readonly (readonly unknown[])[] };
}): Record<string, unknown>[] {
  return spy.mock.calls.flatMap((args) => {
    const [line] = args;
    const structured = typeof line === 'string' ? parseStructuredConsoleMessage(line) : null;
    if (structured === null) return [];
    if (args.length !== 1)
      throw new Error(
        `A structured console line must be the call's only argument; this call had ${args.length}: ${line}`,
      );
    return [structured.fields];
  });
}
