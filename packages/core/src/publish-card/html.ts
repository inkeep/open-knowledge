import {
  PUBLISH_CARD,
  PUBLISH_CARD_FONT_WEIGHTS,
  PUBLISH_CARD_MARK,
  type PublishCardFontWeight,
  publishCardTitleSize,
} from './design.ts';

const { dots, dotsMask, padding, wordmark, eyebrow, title: titleStyle, description } = PUBLISH_CARD;

function escapeXml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function fontFace(weight: PublishCardFontWeight, url: string): string {
  return `@font-face { font-family: "${PUBLISH_CARD.fontFamily}"; font-weight: ${weight}; font-style: normal; src: url("${url}") format("woff"); }`;
}

const DOTS_MASK = `radial-gradient(ellipse ${dotsMask.sizePercent}% ${dotsMask.sizePercent}% at ${dotsMask.xPercent}% ${dotsMask.yPercent}%, transparent ${dotsMask.fromPercent}%, #000 ${dotsMask.toPercent}%)`;

function cardStyle(title: string, fontUrls: Readonly<Record<PublishCardFontWeight, string>>) {
  return [
    ...PUBLISH_CARD_FONT_WEIGHTS.map((weight) => fontFace(weight, fontUrls[weight])),
    `.og { width: ${PUBLISH_CARD.width}px; height: ${PUBLISH_CARD.height}px; position: relative; background: ${PUBLISH_CARD.background}; color: ${PUBLISH_CARD.ink}; overflow: hidden; font-family: "${PUBLISH_CARD.fontFamily}", sans-serif; }`,
    `.og .dots { position: absolute; inset: 0; background-image: radial-gradient(circle, ${dots.color} ${dots.radius}px, transparent ${dots.edge}px); background-size: ${dots.spacing}px ${dots.spacing}px; -webkit-mask-image: ${DOTS_MASK}; mask-image: ${DOTS_MASK}; }`,
    `.og .inner { position: absolute; inset: 0; padding: ${padding.top}px ${padding.side}px ${padding.bottom}px; display: flex; flex-direction: column; justify-content: space-between; box-sizing: border-box; }`,
    `.og .wm { display: flex; align-items: center; gap: ${wordmark.gap}px; height: ${wordmark.markSize}px; font-size: ${wordmark.fontSize}px; font-weight: ${wordmark.fontWeight}; letter-spacing: ${wordmark.letterSpacingEm}em; }`,
    `.og .body { display: flex; flex-direction: column; max-width: ${PUBLISH_CARD.body.maxWidth}px; }`,
    `.og .eb { font-size: ${eyebrow.fontSize}px; font-weight: ${eyebrow.fontWeight}; letter-spacing: ${eyebrow.letterSpacingEm}em; text-transform: uppercase; color: ${eyebrow.color}; margin-bottom: ${eyebrow.marginBottom}px; }`,
    `.og .tt { font-size: ${publishCardTitleSize(title)}px; font-weight: ${titleStyle.fontWeight}; line-height: ${titleStyle.lineHeight}; letter-spacing: ${titleStyle.letterSpacingEm}em; overflow-wrap: anywhere; }`,
    `.og .ds { font-size: ${description.fontSize}px; font-weight: ${description.fontWeight}; color: ${description.color}; margin-top: ${description.marginTop}px; max-width: ${description.maxWidth}px; line-height: ${description.lineHeight}; display: -webkit-box; -webkit-line-clamp: ${description.lines}; -webkit-box-orient: vertical; overflow: hidden; }`,
  ].join('\n');
}

export function publishCardHtml(
  title: string,
  descriptionText: string,
  fontUrls: Readonly<Record<PublishCardFontWeight, string>>,
): string {
  return [
    '<div xmlns="http://www.w3.org/1999/xhtml" class="og">',
    `<style>${cardStyle(title, fontUrls)}</style>`,
    '<div class="dots"></div><div class="inner">',
    `<div class="wm">${PUBLISH_CARD_MARK}<span>${wordmark.text}</span></div>`,
    `<div class="body"><span class="eb">${eyebrow.text}</span><div class="tt">${escapeXml(title)}</div>`,
    descriptionText === '' ? '' : `<div class="ds">${escapeXml(descriptionText)}</div>`,
    '</div></div></div>',
  ].join('');
}
