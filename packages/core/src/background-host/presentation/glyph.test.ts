import { describe, expect, it } from 'vitest';
import { SYNC_DOT_COLORS } from '../../sync-tone.ts';
import { STATUS_GLYPH, STATUS_GLYPH_STATES, statusGlyphSvg } from './glyph.ts';

const SWIFT_PARSER_COMMANDS = /^[MLHVCZ0-9.\s,-]+$/;
const INK = '#1c1c1c';

describe('STATUS_GLYPH', () => {
  it('draws every path with commands the menu-bar path reader understands', () => {
    for (const path of [STATUS_GLYPH.bubble, STATUS_GLYPH.chevron])
      expect(path).toMatch(SWIFT_PARSER_COMMANDS);
  });

  it('has exactly the four status tones and none of the old badges', () => {
    expect([...STATUS_GLYPH_STATES]).toEqual(['none', 'gray', 'green', 'red']);
    expect(Object.keys(STATUS_GLYPH)).not.toContain('badges');
  });

  it('keeps the dot and its ring inside the cutout the bubble leaves for them', () => {
    const { r } = STATUS_GLYPH.cutout;
    expect(STATUS_GLYPH.dotRadius).toBeLessThan(STATUS_GLYPH.ring.r);
    expect(STATUS_GLYPH.ring.r + STATUS_GLYPH.ring.width / 2).toBeLessThan(r);
  });
});

describe('statusGlyphSvg', () => {
  const dots = (svg: string) =>
    (svg.match(/<circle [^>]*\/>/g) ?? []).filter((circle) => !circle.includes('fill="#000"'));

  it('all good is the bubble alone, uncut and in ink', () => {
    const svg = statusGlyphSvg('none', { color: INK });
    expect(svg).not.toContain('mask');
    expect(dots(svg)).toEqual([]);
  });

  it('gray and green cut the bubble and fill the dot in the shared color, with no ring', () => {
    for (const tone of ['gray', 'green'] as const) {
      const svg = statusGlyphSvg(tone, { color: INK });
      expect(svg).toContain('mask="url(#cutout)"');
      expect(dots(svg)).toEqual([expect.stringContaining(`fill="${SYNC_DOT_COLORS[tone]}"`)]);
    }
  });

  it('red carries its thin ring, so it reads without color', () => {
    expect(dots(statusGlyphSvg('red', { color: INK }))).toEqual([
      expect.stringMatching(/fill="none" stroke="#DC2626" stroke-opacity="0.7"/),
      expect.stringContaining(`fill="${SYNC_DOT_COLORS.red}"`),
    ]);
  });

  it('draws the outline layer under the bubble only when an outline is asked for', () => {
    const plain = statusGlyphSvg('gray', { color: '#fff' });
    const outlined = statusGlyphSvg('gray', {
      color: '#fff',
      outline: { color: '#000', width: 7 },
    });
    expect(plain).not.toContain('stroke-width="7"');
    expect(outlined).toContain('stroke-width="7"');
    expect(outlined.indexOf('stroke="#000"')).toBeLessThan(outlined.lastIndexOf('fill="#fff"'));
  });
});
