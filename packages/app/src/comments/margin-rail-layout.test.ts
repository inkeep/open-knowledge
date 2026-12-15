import { describe, expect, test } from 'vitest';
import {
  layoutRail,
  railBand,
  railLeft,
  railPlacement,
  railTrackOffset,
} from './CommentMarginRail';

const RAIL_TOP = 100;
const RAIL_HEIGHT = 600;
const ICON_H = 30;
const JUMP_H = 32;

describe('layoutRail', () => {
  test('centers a lone comment on the line it belongs to', () => {
    const { clusters } = layoutRail([{ id: 'a', y: 400 }], RAIL_TOP, RAIL_HEIGHT);
    expect(clusters).toEqual([{ id: 'a', threadIds: ['a'], top: 400 - ICON_H / 2 }]);
  });

  test('merges comments that would overlap into one count at the first line', () => {
    const { clusters } = layoutRail(
      [
        { id: 'a', y: 400 },
        { id: 'b', y: 405 },
        { id: 'c', y: 410 },
      ],
      RAIL_TOP,
      RAIL_HEIGHT,
    );
    expect(clusters).toEqual([{ id: 'a', threadIds: ['a', 'b', 'c'], top: 400 - ICON_H / 2 }]);
  });

  test('keeps comments with room between them as separate markers', () => {
    const { clusters } = layoutRail(
      [
        { id: 'a', y: 300 },
        { id: 'b', y: 300 + ICON_H + 4 },
      ],
      RAIL_TOP,
      RAIL_HEIGHT,
    );
    expect(clusters.map((cluster) => cluster.threadIds)).toEqual([['a'], ['b']]);
  });

  test('orders by position on screen, not by input order', () => {
    const { clusters } = layoutRail(
      [
        { id: 'low', y: 600 },
        { id: 'high', y: 200 },
      ],
      RAIL_TOP,
      RAIL_HEIGHT,
    );
    expect(clusters.map((cluster) => cluster.id)).toEqual(['high', 'low']);
  });

  test('counts comments outside the viewport, nearest first, without drawing them', () => {
    const { clusters, above, below } = layoutRail(
      [
        { id: 'far-above', y: -900 },
        { id: 'near-above', y: -250 },
        { id: 'in-view', y: 400 },
        { id: 'near-below', y: 900 },
        { id: 'far-below', y: 5000 },
      ],
      RAIL_TOP,
      RAIL_HEIGHT,
    );
    expect(clusters.map((cluster) => cluster.id)).toEqual(['in-view']);
    expect(above).toEqual(['near-above', 'far-above']);
    expect(below).toEqual(['near-below', 'far-below']);
  });

  test('keeps markers clear of the jump buttons at both ends', () => {
    const { clusters } = layoutRail(
      [
        { id: 'above', y: -250 },
        { id: 'top-line', y: RAIL_TOP + 2 },
        { id: 'bottom-line', y: RAIL_TOP + RAIL_HEIGHT - 2 },
        { id: 'below', y: 5000 },
      ],
      RAIL_TOP,
      RAIL_HEIGHT,
    );
    expect(clusters[0].top).toBeGreaterThanOrEqual(RAIL_TOP + JUMP_H);
    expect(clusters[1].top + ICON_H).toBeLessThanOrEqual(RAIL_TOP + RAIL_HEIGHT - JUMP_H);
  });

  test('a hundred comments in view never overlap or leave the rail', () => {
    const crowded = Array.from({ length: 100 }, (_, i) => ({
      id: `t${i}`,
      y: RAIL_TOP + (i * RAIL_HEIGHT) / 100,
    }));
    const { clusters } = layoutRail(crowded, RAIL_TOP, RAIL_HEIGHT);
    expect(clusters.flatMap((cluster) => cluster.threadIds)).toHaveLength(100);
    clusters.forEach((cluster, index) => {
      expect(cluster.top).toBeGreaterThanOrEqual(RAIL_TOP);
      expect(cluster.top).toBeLessThanOrEqual(RAIL_TOP + RAIL_HEIGHT - ICON_H);
      if (index > 0) {
        expect(cluster.top).toBeGreaterThanOrEqual(clusters[index - 1].top + ICON_H);
      }
    });
  });

  test('counts a thread once when its anchor spans several ranges, at the topmost one', () => {
    const { clusters } = layoutRail(
      [
        { id: 'table-thread', y: 450 },
        { id: 'table-thread', y: 300 },
        { id: 'other', y: 380 },
        { id: 'table-thread', y: 600 },
      ],
      RAIL_TOP,
      RAIL_HEIGHT,
    );
    expect(clusters.map((cluster) => cluster.id)).toEqual(['table-thread', 'other']);
    expect(clusters[0].top).toBe(300 - ICON_H / 2);
  });

  test('no comments, nothing to place', () => {
    expect(layoutRail([], RAIL_TOP, RAIL_HEIGHT)).toEqual({
      clusters: [],
      above: [],
      below: [],
      ordered: [],
    });
  });
});

describe('railTrackOffset', () => {
  test('places a line by its share of the whole document', () => {
    expect(railTrackOffset(2500, 5000, 600)).toBe(300);
  });

  test('stays on the track for a position outside the document', () => {
    expect(railTrackOffset(-40, 5000, 600)).toBe(0);
    expect(railTrackOffset(9000, 5000, 600)).toBe(600);
  });

  test('has nothing to divide by in an empty scroller', () => {
    expect(railTrackOffset(100, 0, 600)).toBe(0);
  });
});

describe('railBand', () => {
  const scrollport = { top: 100, height: 600 };
  const TOOLBAR = 56;

  test('starts below the strip the scrollport declares as covered', () => {
    expect(railBand(scrollport, TOOLBAR)).toEqual({ top: 156, height: 544 });
  });

  test('keeps a marker near the top clear of the toolbar', () => {
    const band = railBand(scrollport, TOOLBAR);
    const { clusters } = layoutRail([{ id: 'a', y: band.top + 1 }], band.top, band.height);
    expect(clusters[0].top).toBeGreaterThanOrEqual(scrollport.top + TOOLBAR);
  });

  test('a line hidden behind the toolbar counts as above, not as placed there', () => {
    const band = railBand(scrollport, TOOLBAR);
    const { clusters, above } = layoutRail([{ id: 'a', y: 130 }], band.top, band.height);
    expect(clusters).toEqual([]);
    expect(above).toEqual(['a']);
  });

  test('leaves the band alone when the scrollport declares no inset', () => {
    expect(railBand(scrollport, 0)).toEqual(scrollport);
  });

  test('never reports a negative height for a scrollport shorter than its inset', () => {
    expect(railBand({ top: 100, height: 20 }, TOOLBAR).height).toBe(0);
  });
});

describe('railLeft', () => {
  const RAIL_WIDTH = 34;

  test('sits inside the container when the container fits its pane', () => {
    expect(railLeft({ left: 0, right: 800 }, 900, RAIL_WIDTH)).toBe(800 - RAIL_WIDTH);
  });

  test('follows the clipping edge when the container overflows the pane', () => {
    expect(railLeft({ left: 0, right: 800 }, 500, RAIL_WIDTH)).toBe(500 - RAIL_WIDTH);
  });

  test('declines rather than shrinking once the pane is too narrow', () => {
    expect(railLeft({ left: 0, right: 200 }, 900, RAIL_WIDTH)).toBeNull();
  });

  test('measures the visible width, not the measured one, when deciding', () => {
    expect(railLeft({ left: 0, right: 900 }, 200, RAIL_WIDTH)).toBeNull();
  });

  test('never reports a left that would put the rail past the visible edge', () => {
    for (const clipRight of [300, 400, 640, 1200]) {
      const left = railLeft({ left: 0, right: 1000 }, clipRight, RAIL_WIDTH);
      if (left === null) continue;
      expect(left + RAIL_WIDTH).toBeLessThanOrEqual(clipRight);
    }
  });
});

describe('railPlacement', () => {
  const BASE_RAIL = 34;
  const BASE_RAIL_AND_FULL_TRACK = 44;
  const SCROLLBAR_ROOM = 16;

  test('keeps the full track beside the scrollbar room when the margin holds it', () => {
    expect(railPlacement({ left: 0, right: 720 }, SCROLLBAR_ROOM, 656, 1200)).toEqual({
      left: 720 - SCROLLBAR_ROOM - BASE_RAIL_AND_FULL_TRACK,
      width: BASE_RAIL_AND_FULL_TRACK,
      track: true,
    });
  });

  test('keeps the full track when the margin fits markers, track and scrollbar room exactly', () => {
    expect(railPlacement({ left: 0, right: 400 }, SCROLLBAR_ROOM, 340, 1200)).toEqual({
      left: 340,
      width: BASE_RAIL_AND_FULL_TRACK,
      track: true,
    });
  });

  test('narrows the track to the room it has before leaving it out', () => {
    expect(railPlacement({ left: 0, right: 400 }, SCROLLBAR_ROOM, 345, 1200)).toEqual({
      left: 345,
      width: 39,
      track: true,
    });
    expect(railPlacement({ left: 0, right: 400 }, SCROLLBAR_ROOM, 350, 1200)).toEqual({
      left: 350,
      width: BASE_RAIL,
      track: true,
    });
  });

  test('leaves the track out one pixel short of its narrowest fit', () => {
    expect(railPlacement({ left: 0, right: 400 }, SCROLLBAR_ROOM, 351, 1200)).toEqual({
      left: 351,
      width: BASE_RAIL,
      track: false,
    });
  });

  test('lines the markers up with the text edge and leaves the track out in a narrow margin', () => {
    expect(railPlacement({ left: 0, right: 380 }, SCROLLBAR_ROOM, 340, 1200)).toEqual({
      left: 340,
      width: BASE_RAIL,
      track: false,
    });
  });

  test('fits the track to a clipping edge so its markers stay off the text', () => {
    const placement = railPlacement({ left: 0, right: 400 }, SCROLLBAR_ROOM, 340, 375);
    expect(placement).toEqual({ left: 340, width: 35, track: true });
  });

  test('declines in a pane too narrow for a rail', () => {
    expect(railPlacement({ left: 0, right: 200 }, SCROLLBAR_ROOM, 180, 1200)).toBeNull();
  });
});
