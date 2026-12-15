let pendingPrefill: string | null = null;

export function setReportBugPrefill(text: string): void {
  pendingPrefill = text;
}

export function takeReportBugPrefill(): string | null {
  const value = pendingPrefill;
  pendingPrefill = null;
  return value;
}
