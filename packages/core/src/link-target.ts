export function isAbsoluteLinkTarget(target: string): boolean {
  return /^(?:[/\\]|[A-Za-z]:)/.test(target);
}
