function kmpEnd(text: string, from: number, pattern: string, prefix: Uint32Array): number {
  let matched = 0;
  for (let i = 1; i < pattern.length; i++) {
    while (matched && pattern[i] !== pattern[matched]) matched = prefix[matched - 1];
    if (pattern[i] === pattern[matched]) matched++;
    prefix[i] = matched;
  }
  matched = 0;
  for (let i = from; i < text.length; i++) {
    while (matched && text[i] !== pattern[matched]) matched = prefix[matched - 1];
    if (text[i] === pattern[matched]) matched++;
    if (matched === pattern.length) return i + 1;
  }
  return -1;
}

function missingByAhoCorasick(text: string, patterns: string[]): string[] {
  const capacity = patterns.reduce((sum, pattern) => sum + pattern.length, 1);
  const transitions = new Map<number, number>();
  const firstChild = new Uint32Array(capacity);
  const sibling = new Uint32Array(capacity);
  const label = new Uint16Array(capacity);
  const failure = new Uint32Array(capacity);
  const edge = (state: number, code: number) => state * 65536 + code;
  let states = 1;
  const terminal = patterns.map((pattern) => {
    let state = 0;
    for (let i = 0; i < pattern.length; i++) {
      const code = pattern.charCodeAt(i);
      const key = edge(state, code);
      let child = transitions.get(key);
      if (child === undefined) {
        child = states++;
        transitions.set(key, child);
        label[child] = code;
        sibling[child] = firstChild[state];
        firstChild[state] = child;
      }
      state = child;
    }
    return state;
  });

  const step = (state: number, code: number) => {
    let child = transitions.get(edge(state, code));
    while (state !== 0 && child === undefined) {
      state = failure[state];
      child = transitions.get(edge(state, code));
    }
    return child ?? 0;
  };
  const queue = new Uint32Array(states);
  let tail = 1;
  for (let i = 0; i < tail; i++) {
    const parent = queue[i];
    for (let child = firstChild[parent]; child; child = sibling[child]) {
      if (parent) failure[child] = step(failure[parent], label[child]);
      queue[tail++] = child;
    }
  }

  const seen = new Uint8Array(states);
  let state = 0;
  for (let i = 0; i < text.length; i++) {
    state = step(state, text.charCodeAt(i));
    seen[state] = 1;
  }
  for (let i = tail - 1; i > 0; i--) {
    const child = queue[i];
    if (seen[child]) seen[failure[child]] = 1;
  }
  return patterns.filter((_, i) => !seen[terminal[i]]);
}

export function checkSegments(text: string, segments: string[]) {
  let cursor = 0;
  const prefix = new Uint32Array(segments.reduce((max, s) => Math.max(max, s.length), 0));
  for (const segment of segments) {
    cursor = kmpEnd(text, cursor, segment, prefix);
    if (cursor < 0) {
      return { missing: missingByAhoCorasick(text, segments), outOfOrder: segment };
    }
  }
  return { missing: [], outOfOrder: null };
}
