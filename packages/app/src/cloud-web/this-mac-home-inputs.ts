import type { LocalListedBrain } from '@inkeep/openknowledge-core/local-api';
import type { ThisMacArrival } from '@inkeep/openknowledge-core/shell-bridge';

export type OpenInNewWindow = (brainId: string) => void;

export type RevealBrainFolder = (brainId: string) => Promise<'revealed' | 'not-found'>;

export type OpenFolder = (input?: { readonly startAt?: string }) => void;

export interface SignInUnavailable {
  readonly tryAgain: () => void;
}

export interface AccountSignInAction {
  readonly waiting: boolean;
  readonly browserWaiting: boolean;
  readonly start: () => void;
  readonly stopWaiting: () => void;
  readonly unavailable: SignInUnavailable | null;
}

export interface ThisMacBrainMenuActions {
  readonly openBrainSettings: (brainId: string) => void;
  readonly deleteMissingBrain?: (brainId: string) => void;
  readonly revealBrainFolder?: RevealBrainFolder;
  readonly openInNewWindow?: OpenInNewWindow;
  readonly platform: string;
}

export interface ThisMacBrainCardInputs extends ThisMacBrainMenuActions {
  readonly openBrain: (brainId: string) => void;
  readonly homeDirectory: string | null;
}

export interface BrainsReadFailed {
  readonly tryAgain: () => void;
}

export interface ThisMacHomeInputs extends ThisMacBrainCardInputs {
  readonly brains: readonly LocalListedBrain[] | null | BrainsReadFailed;
  readonly personName: string | null;
  readonly homePath: string;
  readonly arrival: ThisMacArrival | null;
  readonly dismissArrival: () => void;
  readonly newFileIn: (brainId: string) => void;
  readonly askIn: (brainId: string) => void;
  readonly newBrain: () => void;
  readonly openFolder: OpenFolder;
  readonly openFile: () => void;
  readonly signIn?: AccountSignInAction;
}
