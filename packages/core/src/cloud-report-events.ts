export const CLOUD_REPORT_OPEN_EVENT = 'openknowledge:cloud-report-open';

export const CLOUD_REPORT_READY_EVENT = 'openknowledge:cloud-report-ready';

export const CLOUD_REPORT_READY_ATTRIBUTE = 'data-ok-cloud-report-ready';

export function requestCloudReport<E>(view: {
  readonly Event: new (type: string) => E;
  dispatchEvent(event: E): boolean;
}): void {
  view.dispatchEvent(new view.Event(CLOUD_REPORT_OPEN_EVENT));
}
