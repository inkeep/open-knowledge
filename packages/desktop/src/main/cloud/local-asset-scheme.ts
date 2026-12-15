import type { DesktopLogger } from '../desktop-logger.ts';
import {
  CLOUD_RENDER_SCHEME,
  type LocalAssetSchemeDeps,
  localAssetHandler,
  type RenderSchemeRequest,
} from './render-scheme.ts';

export interface LocalAssetSessionLike {
  readonly protocol: {
    handle(scheme: string, handler: (request: RenderSchemeRequest) => Promise<Response>): void;
  };
}

export function installLocalAssetScheme(
  session: LocalAssetSessionLike,
  scheme: LocalAssetSchemeDeps,
  logger: Pick<DesktopLogger, 'debug'>,
): void {
  session.protocol.handle(CLOUD_RENDER_SCHEME, async (request) => {
    const outcome = await localAssetHandler(request, scheme);
    if (outcome.kind === 'refused') {
      logger.debug(
        { event: 'desktop-cloud-render-refused', refusal: outcome.refusal },
        'a window was refused a local file',
      );
    }
    return outcome.response;
  });
}
