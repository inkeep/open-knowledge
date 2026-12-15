import { cdp } from 'vitest/browser';

let testFrameId: string | undefined;

function withoutFragment(url: string) {
  const fragment = url.indexOf('#');
  return fragment === -1 ? url : url.slice(0, fragment);
}

async function findTestFrameId(): Promise<string> {
  if (testFrameId !== undefined) return testFrameId;
  const { frameTree } = await cdp().send('Page.getFrameTree');
  const testUrl = withoutFragment(location.href);
  const frames = [frameTree];
  while (frames.length > 0) {
    const tree = frames.pop();
    if (tree === undefined) break;
    if (withoutFragment(tree.frame.url) === testUrl) {
      testFrameId = tree.frame.id;
      return testFrameId;
    }
    frames.push(...(tree.childFrames ?? []));
  }
  throw new Error('The browser test frame is missing from Chromium');
}

export async function accessibilityNodes() {
  const frameId = await findTestFrameId();
  const { nodes } = await cdp().send('Accessibility.getFullAXTree', { frameId });
  return nodes;
}

export async function exposedAccessibilityNodes() {
  return (await accessibilityNodes()).filter((node) => !node.ignored);
}
