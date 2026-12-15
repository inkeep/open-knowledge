interface PointerTabHold {
  tab: Element;
  allocation: number;
  extraTabWidth: number;
  rowWidth: number;
}

export function paneActionRoom(host: HTMLElement, row: HTMLElement) {
  const strip = row.querySelector<HTMLElement>('[data-editor-tab-overflow-root]');
  const tab = strip?.querySelector<HTMLElement>('[data-editor-tab-sortable][aria-current="page"]');
  const add = strip?.querySelector<HTMLElement>('[data-testid="editor-new-tab-button"]');
  if (!strip || !add || !tab) return 0;
  const style = getComputedStyle(row);
  let room =
    row.getBoundingClientRect().width -
    parseFloat(style.paddingInlineStart) -
    parseFloat(style.paddingInlineEnd) -
    parseFloat(getComputedStyle(host).marginInlineStart) -
    parseFloat(getComputedStyle(tab).minInlineSize) -
    add.getBoundingClientRect().width -
    parseFloat(getComputedStyle(add).marginInlineStart) -
    parseFloat(getComputedStyle(strip).columnGap);
  for (const sibling of row.children) {
    if (sibling === strip || sibling === host || sibling.getClientRects().length === 0) continue;
    const siblingStyle = getComputedStyle(sibling);
    if (siblingStyle.position === 'absolute' || siblingStyle.position === 'fixed') continue;
    room -=
      sibling.getBoundingClientRect().width +
      parseFloat(siblingStyle.marginInlineStart) +
      parseFloat(siblingStyle.marginInlineEnd);
  }
  return room;
}

export function bindPaneActionSlot(host: HTMLDivElement, row: HTMLElement) {
  let allocation = 0;
  let pageWidth = 0;
  let lastOccupiedWidth = 0;
  let lastPage: string | null = null;
  let lastRoom: number | null = null;
  let pointerTab: PointerTabHold | null = null;
  let remeasure: (() => void) | null = null;

  function reserve(width: number) {
    if (width === allocation) return;
    allocation = width;
    host.style.setProperty('--pane-action-width', `${width}px`);
    host.toggleAttribute('data-allocated', width > 0);
  }

  function reserveEmpty(room: number) {
    reserve(Math.max(0, Math.min(lastOccupiedWidth, room)));
  }

  function leaveRow() {
    if (!pointerTab) return;
    pointerTab = null;
    remeasure?.();
  }

  function startSwitch(event: PointerEvent) {
    if (event.button !== 0 || !(event.target instanceof Element)) return;
    if (row.hasAttribute('data-stacked-pane-header')) return;
    const tab = event.target.closest('[data-editor-tab-sortable]');
    const scroll = tab?.closest('[data-editor-tab-scroll]');
    if (!tab || !scroll || tab.hasAttribute('aria-current')) return;
    const viewport = scroll.getBoundingClientRect();
    const target = tab.getBoundingClientRect();
    const toTabEnd = scroll.matches(':dir(rtl)')
      ? viewport.right - target.left
      : target.right - viewport.left;
    const occupied =
      scroll.scrollWidth > scroll.clientWidth ? Math.min(viewport.width, toTabEnd) : viewport.width;
    pointerTab = {
      tab,
      allocation,
      extraTabWidth: Math.max(0, occupied - parseFloat(getComputedStyle(tab).minInlineSize)),
      rowWidth: row.getBoundingClientRect().width,
    };
  }

  function selectedPointerTab() {
    return pointerTab?.tab.getAttribute('aria-current') === 'page' &&
      pointerTab.rowWidth === row.getBoundingClientRect().width &&
      !row.hasAttribute('data-stacked-pane-header')
      ? pointerTab
      : null;
  }

  function keyDown() {
    if (!pointerTab?.tab.hasAttribute('aria-current')) pointerTab = null;
  }

  row.addEventListener('pointerdown', startSwitch, true);
  row.addEventListener('pointerleave', leaveRow);
  row.ownerDocument.addEventListener('keydown', keyDown, true);

  function contentWidth() {
    const style = getComputedStyle(row);
    return (
      row.getBoundingClientRect().width -
      parseFloat(style.paddingInlineStart) -
      parseFloat(style.paddingInlineEnd)
    );
  }

  let rowWidth = row.getBoundingClientRect().width;
  let rowContentWidth = contentWidth();
  function measureRow() {
    const next = row.getBoundingClientRect().width;
    const nextContent = contentWidth();
    if (next === rowWidth && nextContent === rowContentWidth) return;
    if (next !== rowWidth) pointerTab = null;
    rowWidth = next;
    rowContentWidth = nextContent;
    if (!row.hasAttribute('data-stacked-pane-header') && !host.querySelector('button')) {
      pageWidth = 0;
      reserveEmpty(paneActionRoom(host, row));
    }
  }
  const resize = new ResizeObserver(measureRow);
  resize.observe(row, { box: 'border-box' });
  const resizeContent = new ResizeObserver(measureRow);
  resizeContent.observe(row);

  return {
    onRelease(measure: () => void) {
      remeasure = measure;
      return () => {
        remeasure = null;
      };
    },
    foldRoom(room: number) {
      return room - (selectedPointerTab()?.extraTabWidth ?? 0);
    },
    allocate(page: string, room: number, width: number) {
      if (width > 0) lastOccupiedWidth = width;
      if (row.hasAttribute('data-stacked-pane-header')) {
        lastRoom = null;
        pageWidth = 0;
        reserve(0);
        return;
      }
      const resized = lastRoom !== room;
      if (resized || lastPage !== page) pageWidth = 0;
      lastRoom = room;
      lastPage = page;
      if (width === 0) {
        if (resized) reserveEmpty(room);
        return;
      }
      pageWidth = Math.max(width, Math.min(room, pageWidth));
      reserve(Math.max(pageWidth, selectedPointerTab()?.allocation ?? 0));
    },
    dispose() {
      resize.disconnect();
      resizeContent.disconnect();
      row.removeEventListener('pointerdown', startSwitch, true);
      row.removeEventListener('pointerleave', leaveRow);
      row.ownerDocument.removeEventListener('keydown', keyDown, true);
    },
  };
}
