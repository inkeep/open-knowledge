import {
  CLOUD_SIGN_OUT_PENDING_CHOICES,
  type CloudAccountSignOut,
  type CloudSignOutPending,
  type CloudSignOutPendingChoice,
} from '@inkeep/openknowledge-core/desktop-bridge';
import type { UploadEndMode } from '@inkeep/openknowledge-daemon';
import { stagingAccountOf } from '@inkeep/openknowledge-daemon/bindings';
import { originOf } from './account-change.ts';

export interface PendingFile {
  readonly relPath: string;
  readonly account: string | null;
}

interface SignOutUploadsLogger {
  warn(obj: Record<string, unknown>, msg: string): void;
}

export interface SignOutUploadsDeps {
  readonly brains: () => readonly string[];
  readonly signedInAccount: (origin: string) => string | null;
  readonly pendingFiles: (brainUrl: string) => readonly PendingFile[];
  readonly held: (brainUrl: string, relPath: string) => boolean;
  readonly online: (origin: string) => Promise<boolean>;
  readonly endUploads: (brainUrl: string, mode: UploadEndMode) => Promise<void>;
  readonly logger: SignOutUploadsLogger;
}

type SettledUploads = Pick<CloudAccountSignOut, 'uploadsKept'>;

export interface SignOutUploads {
  pending(origin: string): Promise<CloudSignOutPending>;
  settle(origin: string, choice: CloudSignOutPendingChoice): Promise<SettledUploads>;
}

export const NOTHING_PENDING: CloudSignOutPending = { pending: 0, uploading: 0, online: false };

const END_MODE_BY_CHOICE: Readonly<Record<CloudSignOutPendingChoice, UploadEndMode>> = {
  keep: 'abandon',
  discard: 'discard',
};

export function signOutPendingChoice(raw: unknown): CloudSignOutPendingChoice {
  return CLOUD_SIGN_OUT_PENDING_CHOICES.find((choice) => choice === raw) ?? 'keep';
}

export function createSignOutUploads(deps: SignOutUploadsDeps): SignOutUploads {
  function brainsOn(origin: string): string[] {
    const wanted = originOf(origin);
    if (wanted === null) return [];
    return [...new Set(deps.brains())].filter((brainUrl) => originOf(brainUrl) === wanted);
  }

  function ownedBy(brainUrl: string, account: string, owner: string | null): boolean {
    return owner === null || owner === stagingAccountOf(brainUrl, account);
  }

  function departingFiles(origin: string): {
    readonly identified: boolean;
    readonly files: readonly (PendingFile & { readonly projectUrl: string })[];
  } {
    const files = brainsOn(origin).flatMap((brainUrl) =>
      deps.pendingFiles(brainUrl).map((file) => ({ ...file, projectUrl: brainUrl })),
    );
    const account = deps.signedInAccount(origin);
    if (account === null) {
      const owners = new Set(files.flatMap((file) => file.account ?? []));
      const sole = owners.size === 1 ? [...owners][0] : null;
      return {
        identified: false,
        files: files.filter((file) => file.account === null || file.account === sole),
      };
    }
    return {
      identified: true,
      files: files.filter(({ projectUrl: brainUrl, account: owner }) =>
        ownedBy(brainUrl, account, owner),
      ),
    };
  }

  return {
    async pending(origin) {
      const { identified, files } = departingFiles(origin);
      const pending = files.length;
      const uploading = files.filter(
        ({ projectUrl: brainUrl, relPath }) => !deps.held(brainUrl, relPath),
      ).length;
      return {
        pending,
        uploading,
        online: identified && pending > 0 && (await deps.online(origin)),
      };
    },

    async settle(origin, choice) {
      const reachable = choice === 'keep' || (await deps.online(origin));
      const mode = END_MODE_BY_CHOICE[reachable ? choice : 'keep'];
      const account = deps.signedInAccount(origin);
      const departing = account === null ? [] : brainsOn(origin);
      await Promise.all(
        departing.map((brainUrl) =>
          deps.endUploads(brainUrl, mode).catch((err: unknown) => {
            deps.logger.warn(
              { projectUrl: brainUrl, err },
              'pending uploads of a project could not be ended before sign-out',
            );
          }),
        ),
      );
      const kept =
        choice === 'discard' &&
        account !== null &&
        departing.some((brainUrl) =>
          deps
            .pendingFiles(brainUrl)
            .some(({ account: owner }) => ownedBy(brainUrl, account, owner)),
        );
      return { uploadsKept: kept };
    },
  };
}
