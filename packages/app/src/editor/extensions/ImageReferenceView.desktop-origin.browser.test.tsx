import { parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { EditorContent, useEditor } from '@tiptap/react';
import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { afterEach, expect, test } from 'vitest';
import { switchBrainScope } from '@/lib/brain-scope';
import { enterListedBrain } from '@/lib/shown-brain-listing.test-helper';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { sharedExtensions } from './shared';

const BRAIN_ID =
  parseDeviceBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301') ??
  expect.unreachable('the brain id parses');

afterEach(() => {
  switchBrainScope({ brainPath: null });
  Reflect.deleteProperty(window, 'okDesktop');
});

function showLocalBrain(server: string): void {
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    writable: true,
    value: { windowKind: 'main', config: {} },
  });
  enterListedBrain({
    brain: { host: 'device', brainId: BRAIN_ID },
    server,
    name: 'notes',
    folder: '/Users/someone/notes',
  });
}

function Host({ content }: { content: object }) {
  const editor = useEditor({
    extensions: sharedExtensions.map((extension) =>
      extension.name === 'imageReference'
        ? extension.configure({ documentPath: 'all-link-types' })
        : extension,
    ),
    content,
    immediatelyRender: true,
  });
  const [portalTarget] = useState(() => document.createElement('div'));

  useEffect(() => {
    document.body.appendChild(portalTarget);
    return () => portalTarget.remove();
  }, [portalTarget]);

  return createPortal(<EditorContent editor={editor} />, portalTarget);
}

const REFERENCE_IMAGE_DOC = {
  type: 'doc',
  content: [
    {
      type: 'paragraph',
      content: [
        {
          type: 'imageReference',
          attrs: {
            alt: 'Working reference image',
            label: 'valid-image',
            identifier: 'valid-image',
            referenceType: 'full',
          },
        },
      ],
    },
    {
      type: 'linkRefDef',
      attrs: { label: 'valid-image', href: 'assets/working.png' },
    },
  ],
};

test('a desktop window showing a local brain resolves a local definition href against the configured document onto its server origin on initial render', async () => {
  showLocalBrain('http://localhost:53351');

  renderWithI18n(<Host content={REFERENCE_IMAGE_DOC} />);

  await expect
    .poll(() =>
      document
        .querySelector<HTMLImageElement>('span[data-image-reference-view] img')
        ?.getAttribute('src'),
    )
    .toBe(`http://localhost:53351/assets/working.png?openknowledge-brain-id=${BRAIN_ID}`);
});
