export interface BrowserNavigator {
  readonly userAgent: string;
  readonly platform: string;
  readonly maxTouchPoints: number;
  readonly userAgentData?: { readonly mobile: boolean; readonly platform?: string };
}

export function isMobileBrowser(navigator: BrowserNavigator): boolean {
  return (
    navigator.userAgentData?.mobile === true ||
    /Android|iOS/i.test(navigator.userAgentData?.platform ?? '') ||
    /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
  );
}
