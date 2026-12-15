interface DockBadge {
  setBadge(text: string): void;
}

export interface OverlayWindow<Icon> {
  isDestroyed(): boolean;
  setOverlayIcon(overlay: Icon | null, description: string): void;
}

export interface AppBadgeDeps<Icon> {
  readonly platform: NodeJS.Platform;
  readonly dock: DockBadge | undefined;
  readonly setBadgeCount: (count: number) => boolean;
  readonly windows: () => readonly OverlayWindow<Icon>[];
  readonly overlayIcon: () => Icon;
  readonly describe: (count: number) => string;
  readonly label: string | null;
  readonly log: { info(record: Record<string, unknown>, message: string): void };
}

export interface AppBadge<Icon> {
  setUnread(count: number): void;
  attach(window: OverlayWindow<Icon>): void;
}

export function dockBadgeText(label: string | null, unread: number): string {
  if (unread <= 0) return label ?? '';
  return label === null ? String(unread) : `${label} · ${unread}`;
}

export function createAppBadge<Icon>(deps: AppBadgeDeps<Icon>): AppBadge<Icon> {
  let unread = 0;
  let reportedUnsupported = false;

  const paintOverlay = (window: OverlayWindow<Icon>): void => {
    if (window.isDestroyed()) return;
    if (unread > 0) window.setOverlayIcon(deps.overlayIcon(), deps.describe(unread));
    else window.setOverlayIcon(null, '');
  };

  const paint = (): void => {
    switch (deps.platform) {
      case 'darwin':
        deps.dock?.setBadge(dockBadgeText(deps.label, unread));
        return;
      case 'win32':
        for (const window of deps.windows()) paintOverlay(window);
        return;
      default:
        if (!deps.setBadgeCount(unread) && !reportedUnsupported) {
          reportedUnsupported = true;
          deps.log.info(
            { event: 'app-badge.unsupported', platform: deps.platform },
            'this desktop shows no launcher badge',
          );
        }
    }
  };

  if (deps.platform === 'darwin' && deps.label !== null) paint();

  return {
    setUnread(count) {
      const next = Math.max(0, Math.floor(count));
      if (next === unread) return;
      unread = next;
      paint();
    },
    attach(window) {
      if (deps.platform === 'win32' && unread > 0) paintOverlay(window);
    },
  };
}

export const UNREAD_OVERLAY_SIZE = 16;

const OVERLAY_COLOR = { red: 0xe5, green: 0x48, blue: 0x4d } as const;

export function unreadOverlayBitmap(size: number = UNREAD_OVERLAY_SIZE): Buffer {
  const pixels = Buffer.alloc(size * size * 4);
  const center = (size - 1) / 2;
  const radius = size / 2 - 0.5;
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const distance = Math.hypot(x - center, y - center);
      const coverage = Math.min(1, Math.max(0, radius + 0.5 - distance));
      const offset = (y * size + x) * 4;
      const alpha = Math.round(coverage * 255);
      pixels[offset] = Math.round((OVERLAY_COLOR.blue * alpha) / 255);
      pixels[offset + 1] = Math.round((OVERLAY_COLOR.green * alpha) / 255);
      pixels[offset + 2] = Math.round((OVERLAY_COLOR.red * alpha) / 255);
      pixels[offset + 3] = alpha;
    }
  }
  return pixels;
}
