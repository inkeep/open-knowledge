import type * as Daemon from '@inkeep/openknowledge-daemon';
import type {
  LinkReplaceOptions,
  NativeExchangeOptions,
  PublicationExchange,
  PublicationLinkReplace,
} from '@inkeep/openknowledge-daemon';

export type PublicationPath = 'platform' | 'two-step' | 'exchange' | 'link';

export function forcingPublicationPath(
  daemon: typeof Daemon,
  path: () => PublicationPath,
): typeof Daemon {
  return {
    ...daemon,
    createNativeExchange: (options: NativeExchangeOptions = {}): PublicationExchange => {
      const platform = daemon.createNativeExchange(options);
      const swapping = daemon.createNativeExchange({ ...options, platform: 'darwin' });
      const chosen = () => (path() === 'exchange' ? swapping : platform);
      return {
        supports: async (target, purpose) =>
          path() === 'two-step' || path() === 'link' ? false : chosen().supports(target, purpose),
        swap: (from, to, purpose) => chosen().swap(from, to, purpose),
      };
    },
    createLinkReplace: (options: LinkReplaceOptions = {}): PublicationLinkReplace => {
      const linkReplace = daemon.createLinkReplace(options);
      return {
        supports: async (target, purpose) =>
          path() === 'two-step' ? false : linkReplace.supports(target, purpose),
        link: (target, aside, owned) => linkReplace.link(target, aside, owned),
        replace: (from, to, owned, beforeRename) =>
          linkReplace.replace(from, to, owned, beforeRename),
      };
    },
  };
}
