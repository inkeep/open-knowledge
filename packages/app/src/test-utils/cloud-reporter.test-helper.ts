import {
  CLOUD_REPORT_READY_ATTRIBUTE,
  CLOUD_REPORT_READY_EVENT,
} from '@inkeep/openknowledge-core/cloud-request-headers';
import { cloudWebShellHtml } from '@inkeep/openknowledge-core/launcher-shell';

export function enterCloudWebPage(): () => void {
  const marked = new DOMParser().parseFromString(
    cloudWebShellHtml('<!doctype html><html><head></head><body></body></html>'),
    'text/html',
  );
  const markers = [...marked.head.children].map((node) => document.importNode(node, true));
  document.head.append(...markers);
  return () => {
    for (const marker of markers) marker.remove();
  };
}

export function announceCloudReporter(): void {
  document.documentElement.setAttribute(CLOUD_REPORT_READY_ATTRIBUTE, '');
  window.dispatchEvent(new Event(CLOUD_REPORT_READY_EVENT));
}

export function forgetCloudReporter(): void {
  document.documentElement.removeAttribute(CLOUD_REPORT_READY_ATTRIBUTE);
}
