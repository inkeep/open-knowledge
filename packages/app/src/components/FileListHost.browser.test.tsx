import { cleanup, render, screen } from '@testing-library/react';
import { createElement, useEffect, useState } from 'react';
import { afterEach, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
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
  return host === null ? null : (
    <section data-testid="file-list-slot" key={covered ? 'cover' : 'dock'} ref={slotRef} />
  );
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

function ExpandableFileList({ listen }: { listen: () => () => void }) {
  const [expanded, setExpanded] = useState(false);
  useEffect(listen, [listen]);
  return (
    <nav data-testid="file-list">
      <button type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
        Folder
      </button>
    </nav>
  );
}

function mountFileList(initialSlot: 'dock' | 'cover' | null = 'dock', enabled = true) {
  const unlisten = vi.fn();
  const listen = vi.fn(() => unlisten);
  const shell = (slot: 'dock' | 'cover' | null) => (
    <main aria-label="Editor shell">
      <FileListHostProvider enabled={enabled} fileList={<ExpandableFileList listen={listen} />}>
        {slot === null ? null : <MovingSlot covered={slot === 'cover'} />}
      </FileListHostProvider>
    </main>
  );
  const { rerender } = render(shell(initialSlot));
  return { listen, unlisten, setSlot: (slot: 'dock' | 'cover' | null) => rerender(shell(slot)) };
}

test('draws the file list inside the editor card slot', () => {
  const { listen } = mountFileList();

  expect(screen.getByTestId('file-list-slot')).toContainElement(screen.getByTestId('file-list'));
  expect(listen).toHaveBeenCalledTimes(1);
});

test('keeps the file list mounted, with its state, while the slot is gone and after it returns', async () => {
  const { listen, unlisten, setSlot } = mountFileList();
  const fileList = screen.getByTestId('file-list');
  const folder = screen.getByRole('button', { name: 'Folder' });
  await page.getByRole('button', { name: 'Folder' }).click();
  expect(folder).toHaveAttribute('aria-expanded', 'true');

  setSlot(null);
  expect(screen.queryByTestId('file-list-slot')).toBeNull();
  expect(fileList).toContainElement(folder);
  expect(folder).toHaveAttribute('aria-expanded', 'true');
  expect(listen).toHaveBeenCalledTimes(1);
  expect(unlisten).not.toHaveBeenCalled();

  setSlot('dock');
  expect(screen.getByTestId('file-list-slot')).toContainElement(fileList);
  expect(screen.getByRole('button', { name: 'Folder', expanded: true })).toBe(folder);
  expect(listen).toHaveBeenCalledTimes(1);
  expect(unlisten).not.toHaveBeenCalled();
});

test('mounts the file list before any slot exists, so its listeners run from the first render', () => {
  const { listen, setSlot } = mountFileList(null);

  expect(listen).toHaveBeenCalledTimes(1);
  expect(screen.queryByTestId('file-list')).toBeNull();

  setSlot('dock');
  expect(screen.getByTestId('file-list-slot')).toContainElement(screen.getByTestId('file-list'));
  expect(listen).toHaveBeenCalledTimes(1);
});

test('renders no file list and no slot when the window has none', () => {
  const { listen } = mountFileList('dock', false);

  expect(screen.getByRole('main', { name: 'Editor shell' })).toBeInTheDocument();
  expect(screen.queryByTestId('file-list-slot')).toBeNull();
  expect(screen.queryByTestId('file-list')).toBeNull();
  expect(listen).not.toHaveBeenCalled();
});

test('moving to a new slot carries the same file list element across', () => {
  const { listen, setSlot } = mountFileList();
  const first = screen.getByTestId('file-list-slot');
  const fileList = screen.getByTestId('file-list');
  expect(first).toContainElement(fileList);

  setSlot('cover');
  const second = screen.getByTestId('file-list-slot');
  expect(second).not.toBe(first);
  expect(second).toContainElement(fileList);
  expect(listen).toHaveBeenCalledTimes(1);
});
