import { contrastRatio } from '../packages/core/src/theme/base16.ts';

export { MINIMUM_CONTRAST_RATIO } from '../packages/core/src/theme/base16.ts';

interface RenderedColors {
  readonly text: string;
  readonly background: string;
}

interface RenderedTarget {
  evaluate<R>(pageFunction: (element: SVGElement | HTMLElement) => R): Promise<R>;
}

function renderedColors(element: Element): RenderedColors {
  const pixel = (layers: readonly { color: string; alpha: number }[]): Uint8ClampedArray => {
    const canvas = document.createElement('canvas');
    canvas.width = 1;
    canvas.height = 1;
    const context = canvas.getContext('2d');
    if (context === null) throw new Error('the browser gave no canvas context');
    for (const { color, alpha } of layers) {
      context.globalAlpha = alpha;
      context.fillStyle = color;
      context.fillRect(0, 0, 1, 1);
    }
    return context.getImageData(0, 0, 1, 1).data;
  };
  const hex = (rgba: Uint8ClampedArray): string =>
    `#${Array.from(rgba.subarray(0, 3), (channel) => channel.toString(16).padStart(2, '0')).join('')}`;
  let opacity = 1;
  let background: string | null = null;
  for (let node: Element | null = element; node !== null; node = node.parentElement) {
    const style = getComputedStyle(node);
    opacity *= Number.parseFloat(style.opacity);
    if (background === null && pixel([{ color: style.backgroundColor, alpha: 1 }])[3] === 255)
      background = style.backgroundColor;
  }
  const page = { color: background ?? 'white', alpha: 1 };
  return {
    background: hex(pixel([page])),
    text: hex(pixel([page, { color: getComputedStyle(element).color, alpha: opacity }])),
  };
}

export async function renderedContrast(target: RenderedTarget): Promise<number> {
  const { text, background } = await target.evaluate(renderedColors);
  return contrastRatio(text, background);
}
