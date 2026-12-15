import { brainCliDownloadUrl, brainCliProduct } from '../brain/running-product.ts';

export function updateWithAppClosed(check: boolean): string {
  const { productName, cliCommandName } = brainCliProduct();
  return `Open ${productName}, then run \`${cliCommandName} update${check ? ' --check' : ''}\` again, or download the latest version from ${brainCliDownloadUrl()}.`;
}
