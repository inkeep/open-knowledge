import { PUBLISH_CARD, publishCardHtml } from '@inkeep/openknowledge-core/publish-card';
import dmSans300 from '@inkeep/openknowledge-core/publish-card/dm-sans-300.woff?inline';
import dmSans500 from '@inkeep/openknowledge-core/publish-card/dm-sans-500.woff?inline';
import { bytesToBase64 } from '@/lib/bytes-to-base64';

const { width: CARD_WIDTH, height: CARD_HEIGHT } = PUBLISH_CARD;

function cardSvg(title: string, description: string): string {
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${CARD_WIDTH}" height="${CARD_HEIGHT}">`,
    `<foreignObject width="${CARD_WIDTH}" height="${CARD_HEIGHT}">`,
    publishCardHtml(title, description, { 300: dmSans300, 500: dmSans500 }),
    '</foreignObject></svg>',
  ].join('');
}

export async function drawCard(title: string, description: string): Promise<string> {
  const image = new Image(CARD_WIDTH, CARD_HEIGHT);
  image.decoding = 'async';
  image.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(cardSvg(title, description))}`;
  await image.decode();
  const canvas = document.createElement('canvas');
  canvas.width = CARD_WIDTH;
  canvas.height = CARD_HEIGHT;
  const context = canvas.getContext('2d');
  if (context === null) throw new Error('The card canvas is unavailable');
  context.drawImage(image, 0, 0, CARD_WIDTH, CARD_HEIGHT);
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
  if (blob === null) throw new Error('The card did not encode');
  return bytesToBase64(new Uint8Array(await blob.arrayBuffer()));
}
