import { cleanup, render, screen } from '@testing-library/react';
import { createElement, useState } from 'react';
import { afterEach, expect, test } from 'vitest';
import { FileListHostProvider, useAttachFileListHost, useFileListHost } from './FileListHost';

afterEach(cleanup);

let probeDisconnects = 0;

class FileTreeHostProbe extends HTMLElement {
  connectedCallback() {
    this.setAttribute('data-connected', 'true');
  }

  connectedMoveCallback() {}

  disconnectedCallback() {
    probeDisconnects += 1;
  }
}

if (customElements.get('file-tree-host-probe') === undefined)
  customElements.define('file-tree-host-probe', FileTreeHostProbe);

function MovingSlot({ covered }: { covered: boolean }) {
  const host = useFileListHost();
  const [slot, setSlot] = useState<HTMLDivElement | null>(null);
  const prepareForMove = useAttachFileListHost(host, slot);
  const [slotRef] = useState(() => (target: HTMLDivElement) => {
    setSlot(target);
    return () => {
      prepareForMove(target);
      setSlot(null);
    };
  });
  return <section key={covered ? 'cover' : 'dock'} ref={slotRef} />;
}

function FocusSlots({ covered }: { covered: boolean }) {
  return (
    <FileListHostProvider enabled fileList={<div data-testid="file-control-host" />}>
      <button type="button">Editor</button>
      <MovingSlot covered={covered} />
    </FileListHostProvider>
  );
}

test.each([
  { action: 'retain', shadow: false, expected: 'file' },
  { action: 'focus-editor', shadow: false, expected: 'editor' },
  { action: 'blur', shadow: false, expected: 'body' },
  { action: 'retain', shadow: true, expected: 'file' },
  { action: 'focus-editor', shadow: true, expected: 'editor' },
  { action: 'blur', shadow: true, expected: 'body' },
] as const)(
  'Chromium slot removal preserves the focus choice: %j',
  ({ action, shadow, expected }) => {
    const { rerender } = render(<FocusSlots covered />);
    const container = screen.getByTestId('file-control-host');
    if (shadow) container.tabIndex = 0;
    const root = shadow ? container.attachShadow({ mode: 'open' }) : container;
    const file = document.createElement('button');
    file.textContent = 'Selected file';
    root.appendChild(file);
    file.focus();
    expect(shadow ? container.shadowRoot?.activeElement : document.activeElement).toBe(file);
    const editor = screen.getByRole('button', { name: 'Editor' });
    if (action === 'focus-editor') editor.focus();
    if (action === 'blur') file.blur();
    rerender(<FocusSlots covered={false} />);
    let active = document.activeElement;
    while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
    expect(active).toBe({ file, editor, body: document.body }[expected]);
  },
);

test('keeps a mounted tree connected while its slot is replaced', () => {
  function ProbeShell({ second }: { second: boolean }) {
    return (
      <FileListHostProvider
        enabled
        fileList={createElement('file-tree-host-probe', { 'data-testid': 'tree-probe' })}
      >
        <MovingSlot covered={second} />
      </FileListHostProvider>
    );
  }

  probeDisconnects = 0;
  const { rerender } = render(<ProbeShell second={false} />);
  const probe = screen.getByTestId('tree-probe');
  expect(probe.isConnected).toBe(true);
  const disconnectsBeforeMove = probeDisconnects;

  rerender(<ProbeShell second />);

  expect(probe.isConnected).toBe(true);
  expect(probeDisconnects).toBe(disconnectsBeforeMove);
});
