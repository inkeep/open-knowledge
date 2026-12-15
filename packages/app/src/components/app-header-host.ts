import { createContext, type ReactNode } from 'react';

export interface AppHeaderSlots {
  readonly header: HTMLElement;
  readonly leading: HTMLElement;
  readonly leadingSlot: HTMLElement;
  readonly centre: HTMLElement;
  readonly centreSlot: HTMLElement;
  readonly trailing: HTMLElement;
  readonly trailingSlot: HTMLElement;
  readonly paneSlot: HTMLElement;
}

export interface AppHeaderHost {
  readonly slots: AppHeaderSlots | null;
  readonly brainName: string | null;
  readonly onAccountSignOutChange: (signOut: (() => void) | null) => void;
  readonly joinAction: ReactNode;
  readonly actions: ReactNode;
  readonly actionsUnread: number;
  readonly claimActions: () => () => void;
}

export const AppHeaderHostContext = createContext<AppHeaderHost | null>(null);
