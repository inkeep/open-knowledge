const FILLED: Readonly<Record<string, string>> = { brainId: 'local', workspaceId: 'acme' };

export function concretePath(template: string): string {
  return template.replaceAll(/\{(\w+)\}/g, (_match, name: string) => FILLED[name] ?? `${name}-1`);
}
