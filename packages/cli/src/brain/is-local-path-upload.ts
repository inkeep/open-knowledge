export function isLocalPathUpload(tool: string, args: Record<string, unknown>): boolean {
  return tool === 'upload' && args.path !== undefined;
}
