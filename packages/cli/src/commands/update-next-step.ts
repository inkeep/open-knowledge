import {
  brainCliDownloadUrl,
  brainCliProduct,
  brainCliProductName,
  OSS_REBUILD_ADVICE,
} from '../brain/running-product.ts';

export function updateWithAppClosed(check: boolean): string {
  const product = brainCliProductName();
  if (product === 'oss') return `${OSS_REBUILD_ADVICE}.`;
  const { productName, cliCommandName } = brainCliProduct();
  return `Open ${productName}, then run \`${cliCommandName} update${check ? ' --check' : ''}\` again, or download the latest version from ${brainCliDownloadUrl(product)}.`;
}
