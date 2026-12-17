import type { LocalListedBrain } from '@inkeep/openknowledge-core/local-api';
import {
  type BrainIdentity,
  BrainIdentitySchema,
  parseCloudBrainId,
  parseDeviceBrainId,
} from '@inkeep/openknowledge-core/names';
import { clients } from '@/lib/data/clients/installed-clients';
import { type ClickModifiers, isPlainActivation } from './brain-switch';
import { landingBridge } from './desktop-window/window-bridge';
import { brainAvailabilityShape } from './this-mac-brain-availability';

const BRAIN_LINK_ATTRIBUTE = 'data-brain-link';
const DOCUMENT_CONTENT = '.ProseMirror, .cm-editor';

export type NewWindowGestureTarget =
  | { readonly brain: BrainIdentity }
  | { readonly activate: () => void };

export function isNewWindowGesture(event: ClickModifiers & Pick<MouseEvent, 'type'>): boolean {
  if (event.type === 'auxclick') return event.button === 1;
  return event.button === 0 && !isPlainActivation(event);
}

export function cloudBrainOf(rawBrainId: string): BrainIdentity | null {
  const brainId = parseCloudBrainId(rawBrainId);
  const server = clients().cloudServer;
  return brainId === undefined || server === null ? null : { host: 'cloud', server, brainId };
}

export function mayOpenInNewWindow(brain: LocalListedBrain): boolean {
  return brainAvailabilityShape(brain.availability).badge !== 'not-found';
}

export function newWindowBrainOf(brain: LocalListedBrain): BrainIdentity | null {
  if (!mayOpenInNewWindow(brain)) return null;
  const brainId = parseDeviceBrainId(brain.id);
  return brainId === undefined ? null : { host: 'device', brainId };
}

export function openBrainInNewWindow(brain: BrainIdentity): void {
  void landingBridge().openWindow({ brain });
}

export function openLocalBrainInNewWindow(brainId: string): void {
  const parsed = parseDeviceBrainId(brainId);
  if (parsed !== undefined) openBrainInNewWindow({ host: 'device', brainId: parsed });
}

export function brainLinkMarker(brain: BrainIdentity): { readonly 'data-brain-link': string } {
  return { [BRAIN_LINK_ATTRIBUTE]: JSON.stringify(brain) };
}

export function newWindowMarkerOf(brain: LocalListedBrain): {
  readonly 'data-brain-link'?: string;
} {
  const identity = newWindowBrainOf(brain);
  return identity === null ? {} : brainLinkMarker(identity);
}

export function answerNewWindowGesture(event: MouseEvent, target: NewWindowGestureTarget): void {
  event.preventDefault();
  event.stopPropagation();
  if ('brain' in target) openBrainInNewWindow(target.brain);
  else target.activate();
}

function appLinkOf(event: MouseEvent): HTMLAnchorElement | null {
  for (const target of event.composedPath()) {
    if (!(target instanceof HTMLAnchorElement) || target.href === '') continue;
    if (target.closest(DOCUMENT_CONTENT) !== null) return null;
    return new URL(target.href).origin === window.location.origin ? target : null;
  }
  return null;
}

export function watchNewWindowGestures(root: Document): () => void {
  const listener = (event: MouseEvent) => {
    if (!isNewWindowGesture(event)) return;
    const link = appLinkOf(event);
    if (link === null) return;
    const marker = link.getAttribute(BRAIN_LINK_ATTRIBUTE);
    answerNewWindowGesture(
      event,
      marker === null
        ? { activate: () => link.click() }
        : { brain: BrainIdentitySchema.parse(JSON.parse(marker)) },
    );
  };
  root.addEventListener('click', listener, true);
  root.addEventListener('auxclick', listener, true);
  return () => {
    root.removeEventListener('click', listener, true);
    root.removeEventListener('auxclick', listener, true);
  };
}
