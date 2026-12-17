export function bindingOnServer(projectUrl: string, selected: string | null | undefined): boolean {
  return (
    selected === undefined || (selected !== null && URL.parse(projectUrl)?.origin === selected)
  );
}
