import { agentSignInUrl } from '@inkeep/openknowledge-core/constants/product';
import { launchUrl } from '../utils/open-browser.ts';
import { brainCliProduct } from './running-product.ts';

export function openCloudAppSignIn(env?: NodeJS.ProcessEnv): Promise<boolean> {
  if (process.env.OK_LOCAL_DEV_PROFILE !== undefined) return Promise.resolve(false);
  return new Promise((resolve) => {
    launchUrl(agentSignInUrl(brainCliProduct().protocolScheme), { background: true, env }, (err) =>
      resolve(err === null),
    );
  });
}
