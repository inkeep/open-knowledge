export function formatLaunchExamples(commandName: string): string {
  return `
Examples:
  ${commandName}                         Launch the desktop app (or start a local server if it isn't installed)
  ${commandName} notes.md                Open a single markdown file in the editor
  ${commandName} ./specs/foo/SPEC.md     Open a file inside a brain, focused on that doc`;
}
