export const PUBLISH_CARD_FONT_WEIGHTS = [300, 500] as const;

export type PublishCardFontWeight = (typeof PUBLISH_CARD_FONT_WEIGHTS)[number];

export const PUBLISH_CARD = {
  width: 1200,
  height: 630,
  background: '#fbf9f4',
  ink: '#1a1a1a',
  fontFamily: 'DM Sans',
  dots: { color: '#e3e3e1', radius: 1.8, edge: 2, spacing: 24 },
  dotsMask: { sizePercent: 120, xPercent: 60, yPercent: 70, fromPercent: 35, toPercent: 75 },
  padding: { top: 64, side: 72, bottom: 160 },
  wordmark: {
    text: 'OpenKnowledge',
    markSize: 44,
    gap: 10,
    fontSize: 30,
    fontWeight: 500 satisfies PublishCardFontWeight,
    letterSpacingEm: -0.02,
  },
  body: { maxWidth: 1056 },
  eyebrow: {
    text: 'Page',
    fontSize: 22,
    fontWeight: 500 satisfies PublishCardFontWeight,
    letterSpacingEm: 0.14,
    color: '#3784ff',
    marginBottom: 18,
  },
  title: {
    fontWeight: 300 satisfies PublishCardFontWeight,
    lineHeight: 1.05,
    letterSpacingEm: -0.02,
  },
  description: {
    fontSize: 26,
    fontWeight: 500 satisfies PublishCardFontWeight,
    color: '#71717a',
    marginTop: 28,
    maxWidth: 1000,
    lineHeight: 1.3,
    lines: 2,
  },
} as const;

export const PUBLISH_CARD_MARK = [
  `<svg xmlns="http://www.w3.org/2000/svg" width="${PUBLISH_CARD.wordmark.markSize}" height="${PUBLISH_CARD.wordmark.markSize}" viewBox="0 0 78 80" fill="none" aria-hidden="true">`,
  '<path d="M66.8902 16.1017C58.2694 3.86669 46.1739 -0.690239 29.9182 2.17749C21.3995 3.67813 13.4602 9.555 8.67934 17.9009C3.93974 26.1701 2.98514 35.6533 6.05714 43.9166C9.31574 52.6868 16.7168 58.4752 24.2299 63.4231C25.7973 64.4562 26.1351 65.7172 26.3551 68.9896C26.5221 71.4625 26.799 75.6011 30.6842 77.7204C31.8176 78.3372 33.0648 78.6515 34.3946 78.6515C37.0796 78.6515 39.4033 77.3649 40.5189 76.7482C47.1049 73.1046 68.8878 59.7147 72.6453 40.4027C74.3444 31.6679 70.9797 21.9019 66.8922 16.1017H66.8902Z" fill="#ffffff"/>',
  '<path d="M37.4214 71.154C28.7888 75.929 36.787 64.0397 27.7458 58.0843C21.6372 54.0616 14.788 49.0568 12.0499 41.6911C6.74463 27.4192 17.5438 10.8473 31.028 8.47262C45.1977 5.97613 54.6946 9.8947 61.6635 19.7844C65.2089 24.8167 67.6013 32.8365 66.3658 39.1828C63.6906 52.9341 49.073 64.7075 37.4214 71.154Z" fill="#69a3ff"/>',
  '<path d="M52.7244 29.2638C53.4665 28.5217 54.6697 28.5217 55.4119 29.2638C56.154 30.0059 56.154 31.2091 55.4119 31.9513L49.2589 38.1042L46.5715 35.4167L52.7244 29.2638Z" fill="#d5e5ff"/>',
  '<path d="M55.4119 38.8821C56.154 39.6242 56.154 40.8274 55.4119 41.5696C54.6698 42.3117 53.4665 42.3117 52.7244 41.5696L46.5715 35.4166L49.259 32.7292L55.4119 38.8821Z" fill="#d5e5ff"/>',
  '</svg>',
].join('');

export function publishCardTitleSize(title: string): number {
  if (title.length > 36) return 64;
  if (title.length > 24) return 76;
  return 88;
}
