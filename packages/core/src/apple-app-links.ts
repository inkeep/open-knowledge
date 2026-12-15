import {
  APPLE_TEAM_ID,
  DESKTOP_PRODUCTS,
  PACKAGED_DESKTOP_PRODUCT_NAMES,
} from './constants/product.ts';
import {
  RESERVED_WORKSPACE_ALIASES,
  SHORT_WORKSPACE_ALIAS_MAX_LENGTH,
} from './public-api/alias-schema.ts';

export const APPLE_APP_LINKS_PATH = '/.well-known/apple-app-site-association';

interface AppleAppLinkComponent {
  readonly '/': string;
  readonly exclude?: true;
}

interface AppleAppLinks {
  readonly applinks: {
    readonly details: readonly {
      readonly appIDs: readonly string[];
      readonly components: readonly AppleAppLinkComponent[];
    }[];
  };
}

function keptInBrowser(path: string): AppleAppLinkComponent {
  return { '/': path, exclude: true };
}

const SHORT_FIRST_SEGMENTS = Array.from({ length: SHORT_WORKSPACE_ALIAS_MAX_LENGTH }, (_, index) =>
  '?'.repeat(index + 1),
);

export function appleAppLinks(): AppleAppLinks {
  return {
    applinks: {
      details: [
        {
          appIDs: PACKAGED_DESKTOP_PRODUCT_NAMES.map(
            (name) => `${APPLE_TEAM_ID}.${DESKTOP_PRODUCTS[name].appId}`,
          ),
          components: [
            ...['.well-known', ...RESERVED_WORKSPACE_ALIASES, ...SHORT_FIRST_SEGMENTS].map(
              (segment) => keptInBrowser(`/${segment}/*`),
            ),
            { '/': '/?*/?*/~/*' },
            { '/': '/?*/?*/~' },
            keptInBrowser('/*.*'),
            keptInBrowser('/?*/?*/?*'),
            keptInBrowser('/?*/~*'),
            { '/': '/?*/?*' },
          ],
        },
      ],
    },
  };
}
