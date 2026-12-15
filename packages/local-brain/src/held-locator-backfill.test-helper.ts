import { backfillLocalBrainMetadata } from './discovery.ts';

const [stateRoot] = process.argv.slice(2);
if (!stateRoot) throw new Error('Expected a state root');
await backfillLocalBrainMetadata({ stateRoot });
