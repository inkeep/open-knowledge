export interface LintNavDetail {
  documentPath: string;
  line: number;
  column: number;
  onNavigated?: (target: HTMLElement) => void;
}

export const LINT_NAV_EVENT = 'openknowledge:lint-nav';
