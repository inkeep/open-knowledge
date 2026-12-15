import { expectBlockedNetworkRequest } from '../../no-net-connect';
import {
  defineDeclaredFetchBlockTest,
  defineSwallowedFetchBlockTest,
  defineSwallowedNodeHttpBlockTest,
} from './shared-worker.test-helper';

defineSwallowedNodeHttpBlockTest();
defineSwallowedFetchBlockTest();
defineDeclaredFetchBlockTest(expectBlockedNetworkRequest);
