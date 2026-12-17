export interface TokenHunk {
  readonly baseStart: number;
  readonly baseEnd: number;
  readonly sideStart: number;
  readonly sideEnd: number;
}

export interface AlignmentBudget {
  histogram: number;
  myers: number;
}

function depthLimit(size: number): number {
  return Math.max(48, Math.floor(Math.sqrt(size)));
}

export function alignmentBudget(size: number): AlignmentBudget {
  return {
    histogram: 64 * size,
    myers: Math.min(4 * size * depthLimit(size), 2 ** 23 + 16 * size),
  };
}

interface Range {
  x: number;
  y: number;
  endX: number;
  endY: number;
}

interface Search {
  base: Uint32Array;
  side: Uint32Array;
  budget: AlignmentBudget;
  head: Uint32Array;
  next: Uint32Array;
  frequency: Uint32Array;
  otherFrequency: Uint32Array;
  forward: Int32Array;
  reverse: Int32Array;
}

function intern(tokens: readonly string[], start: number, end: number, ids: Map<string, number>) {
  const result = new Uint32Array(end - start);
  for (let i = start; i < end; i++) {
    const token = tokens[i];
    let id = ids.get(token);
    if (id === undefined) {
      id = ids.size;
      ids.set(token, id);
    }
    result[i - start] = id;
  }
  return result;
}

function patienceAnchor(singles: readonly Range[]): Range | undefined {
  if (!singles.length) return;
  const tails: number[] = [];
  const previous = new Int32Array(singles.length);
  for (let i = 0; i < singles.length; i++) {
    const x = singles[i].x;
    let low = 0;
    let high = tails.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (singles[tails[middle]].x < x) low = middle + 1;
      else high = middle;
    }
    previous[i] = low ? tails[low - 1] : -1;
    tails[low] = i;
  }
  let index = tails[tails.length - 1];
  for (let step = tails.length >> 1; step > 0; step--) index = previous[index];
  return singles[index];
}

function histogram(search: Search, box: Range): Range | 'aligned' | undefined {
  const { base, side, head, next, frequency, otherFrequency, budget } = search;
  const cost = 3 * (box.endX - box.x + box.endY - box.y);
  if (budget.histogram < cost) {
    budget.histogram = 0;
    return;
  }
  budget.histogram -= cost;
  for (let x = box.x; x < box.endX; x++) {
    head[base[x]] = 0;
    frequency[base[x]] = 0;
    otherFrequency[base[x]] = 0;
  }
  for (let y = box.y; y < box.endY; y++) {
    head[side[y]] = 0;
    frequency[side[y]] = 0;
    otherFrequency[side[y]] = 0;
  }
  for (let x = box.endX - 1; x >= box.x; x--) {
    const id = base[x];
    frequency[id]++;
    next[x] = head[id];
    head[id] = x + 1;
  }
  for (let y = box.y; y < box.endY; y++) otherFrequency[side[y]]++;

  if (box.endX - box.x === box.endY - box.y) {
    let offset = 0;
    while (box.x + offset < box.endX) {
      const a = base[box.x + offset];
      const b = side[box.y + offset];
      if (a !== b && (otherFrequency[a] || frequency[b])) break;
      offset++;
    }
    if (box.x + offset === box.endX) return 'aligned';
  }

  let best: Range | undefined;
  const singles: Range[] = [];
  let rarity = 33;
  let longest = 1;
  for (let j = box.y; j < box.endY; ) {
    if (!budget.histogram) return best;
    budget.histogram--;
    const id = side[j];
    let resume = j + 1;
    const count = Math.max(frequency[id], otherFrequency[id]);
    if (count <= 32) {
      for (let position = head[id]; position; position = next[position - 1]) {
        if (!budget.histogram) return best;
        budget.histogram--;
        let x = position - 1;
        let y = j;
        let endX = x + 1;
        let endY = j + 1;
        let rarest = count;
        while (x > box.x && y > box.y && base[x - 1] === side[y - 1]) {
          if (!budget.histogram) return best;
          budget.histogram--;
          x--;
          y--;
          rarest = Math.min(rarest, Math.max(frequency[base[x]], otherFrequency[base[x]]));
        }
        while (endX < box.endX && endY < box.endY && base[endX] === side[endY]) {
          if (!budget.histogram) return best;
          budget.histogram--;
          const token = base[endX++];
          endY++;
          rarest = Math.min(rarest, Math.max(frequency[token], otherFrequency[token]));
        }
        resume = Math.max(resume, endY);
        const length = endY - y;
        if (length === 1 && rarest === 1) singles.push({ x, y, endX, endY });
        if (length > 1 && (rarest < rarity || (rarest === rarity && length > longest))) {
          while (Math.max(frequency[base[x]], otherFrequency[base[x]]) > rarest) {
            if (!budget.histogram) return best;
            budget.histogram--;
            x++;
            y++;
          }
          best = { x, y, endX, endY };
          rarity = rarest;
          longest = length;
        }
      }
    }
    j = resume;
  }
  return best ?? patienceAnchor(singles);
}

function bisect(search: Search, box: Range): Range {
  const { base, side, budget, forward, reverse } = search;
  const width = box.endX - box.x;
  const height = box.endY - box.y;
  const delta = width - height;
  const limit = Math.min(Math.ceil((width + height) / 2), depthLimit(width + height));
  const center = limit + 1;
  forward[center] = 0;
  reverse[center] = 0;
  let splitX = box.x + Math.floor(width / 2);
  let splitY = box.y + Math.ceil(height / 2);
  let progress = 0;
  searchDepth: for (let d = 1; d <= limit; d++) {
    for (let pass = 0; pass < 2; pass++) {
      const fromEnd = pass === 1;
      const wave = fromEnd ? reverse : forward;
      const opposite = fromEnd ? forward : reverse;
      const otherDepth = fromEnd ? d : d - 1;
      const check = (delta & 1) === (fromEnd ? 0 : 1);
      for (let k = -d; k <= d; k += 2) {
        if (!budget.myers) break searchDepth;
        budget.myers--;
        const index = center + k;
        const remove = k === -d ? -1 : wave[index - 1];
        const add = k === d ? -1 : wave[index + 1];
        let x = remove >= 0 && remove < width ? remove + 1 : -1;
        if (add > x && add - k <= height) x = add;
        if (x < 0) {
          wave[index] = -1;
          continue;
        }
        let y = x - k;
        while (x < width && y < height) {
          if (!budget.myers) break searchDepth;
          budget.myers--;
          const a = fromEnd ? box.endX - 1 - x : box.x + x;
          const b = fromEnd ? box.endY - 1 - y : box.y + y;
          if (base[a] !== side[b]) break;
          x++;
          y++;
        }
        wave[index] = x;
        const oppositeK = delta - k;
        const cross =
          check && Math.abs(oppositeK) <= otherDepth && opposite[center + oppositeK] >= width - x;
        if ((cross || x + y > progress) && x + y < width + height) {
          progress = x + y;
          splitX = fromEnd ? box.endX - x : box.x + x;
          splitY = fromEnd ? box.endY - y : box.y + y;
          if (cross) break searchDepth;
        }
      }
    }
  }
  return { x: splitX, y: splitY, endX: splitX, endY: splitY };
}

function greedy(search: Search, box: Range, matches: Uint32Array) {
  const { base, side, head, next } = search;
  for (let x = box.x; x < box.endX; x++) head[base[x]] = 0;
  for (let y = box.endY - 1; y >= box.y; y--) {
    next[y] = head[side[y]];
    head[side[y]] = y + 1;
  }
  let cursor = box.y;
  for (let x = box.x; x < box.endX && cursor < box.endY; x++) {
    const id = base[x];
    let position = head[id];
    while (position && position <= cursor) position = next[position - 1];
    if (position) {
      matches[x] = position;
      cursor = position;
      head[id] = next[position - 1];
    } else head[id] = 0;
  }
}

function matchRanges(search: Search): Uint32Array {
  const { base, side, budget } = search;
  const matches = new Uint32Array(base.length);
  const stack = [{ x: 0, y: 0, endX: base.length, endY: side.length }];
  for (let box = stack.pop(); box; box = stack.pop()) {
    while (box.x < box.endX && box.y < box.endY && base[box.x] === side[box.y]) {
      matches[box.x++] = ++box.y;
    }
    if (box.x === box.endX || box.y === box.endY) continue;
    let anchor = histogram(search, box);
    if (anchor === 'aligned') {
      for (let x = box.x, y = box.y; x < box.endX; x++, y++) {
        if (base[x] === side[y]) matches[x] = y + 1;
      }
      continue;
    }
    if (!anchor) {
      while (box.x < box.endX && box.y < box.endY && base[box.endX - 1] === side[box.endY - 1]) {
        matches[--box.endX] = box.endY--;
      }
      if (box.x === box.endX || box.y === box.endY) continue;
      if (budget.myers < 2) {
        budget.myers = 0;
        greedy(search, box, matches);
        continue;
      }
      anchor = bisect(search, box);
    }
    for (let x = anchor.x; x < anchor.endX; x++) matches[x] = anchor.y + 1 + x - anchor.x;
    if (anchor.endX < box.endX && anchor.endY < box.endY) {
      stack.push({ x: anchor.endX, y: anchor.endY, endX: box.endX, endY: box.endY });
    }
    if (anchor.x > box.x && anchor.y > box.y) {
      stack.push({ x: box.x, y: box.y, endX: anchor.x, endY: anchor.y });
    }
  }
  return matches;
}

export function alignTokens(
  base: readonly string[],
  side: readonly string[],
  budget = alignmentBudget(base.length + side.length),
): TokenHunk[] {
  let start = 0;
  let endX = base.length;
  let endY = side.length;
  while (start < endX && start < endY && base[start] === side[start]) start++;
  while (endX > start && endY > start && base[endX - 1] === side[endY - 1]) {
    endX--;
    endY--;
  }
  if (start === endX && start === endY) return [];
  if (start === endX || start === endY || (endX === start + 1 && endY === start + 1)) {
    return [{ baseStart: start, baseEnd: endX, sideStart: start, sideEnd: endY }];
  }
  const ids = new Map<string, number>();
  const a = intern(base, start, endX, ids);
  const b = intern(side, start, endY, ids);
  let trailer = 0;
  while (endX + trailer < base.length && ids.has(base[endX + trailer])) trailer++;
  endX += trailer;
  endY += trailer;
  const capacity = 2 * depthLimit(endX + endY - 2 * start) + 3;
  const matches = matchRanges({
    base: trailer ? intern(base, start, endX, ids) : a,
    side: trailer ? intern(side, start, endY, ids) : b,
    budget,
    head: new Uint32Array(ids.size),
    next: new Uint32Array(Math.max(endX, endY) - start),
    frequency: new Uint32Array(ids.size),
    otherFrequency: new Uint32Array(ids.size),
    forward: new Int32Array(capacity),
    reverse: new Int32Array(capacity),
  });
  const result: TokenHunk[] = [];
  let baseStart = start;
  let sideStart = start;
  for (let i = 0; i < matches.length; i++) {
    if (!matches[i]) continue;
    const x = start + i;
    const y = start + matches[i] - 1;
    if (baseStart !== x || sideStart !== y) {
      result.push({ baseStart, baseEnd: x, sideStart, sideEnd: y });
    }
    baseStart = x + 1;
    sideStart = y + 1;
  }
  if (baseStart !== endX || sideStart !== endY) {
    result.push({ baseStart, baseEnd: endX, sideStart, sideEnd: endY });
  }
  return result;
}
