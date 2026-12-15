import { computeBodyStats } from './document-stats';

self.onmessage = (event: MessageEvent<string>) => {
  self.postMessage(computeBodyStats(event.data));
};
