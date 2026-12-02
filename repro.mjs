// Demonstrates that the Firestore emulator fires snapshotsInSync() while only
// part of a single atomic WriteBatch has been delivered. See README.md.
import { initializeApp, SDK_VERSION } from 'firebase/app';
import {
  collection,
  connectFirestoreEmulator,
  disableNetwork,
  doc,
  enableNetwork,
  getFirestore,
  onSnapshot,
  onSnapshotsInSync,
  query,
  where,
  writeBatch,
} from 'firebase/firestore';

const env = process.env;
const target = env.TARGET ?? 'emulator';
const mode = env.MODE ?? 'reconnect';
const cycles = Number(env.CYCLES ?? 20);

const options =
  target === 'real'
    ? { apiKey: env.FIREBASE_API_KEY, projectId: env.FIREBASE_PROJECT_ID }
    : { apiKey: 'fake-api-key', projectId: 'demo-emulator-bug' };

// Two independent clients, each with its own connection to the backend: one
// commits the batches, the other listens to them.
function client(name) {
  const db = getFirestore(initializeApp(options, name));
  if (target !== 'real') connectFirestoreEmulator(db, 'localhost', 8080);
  return db;
}
const writer = client('writer');
const listener = client('listener');

const log = (line) => console.log(`[${new Date().toISOString().slice(11, 23)}] ${line}`);

// Only this run's documents, so earlier runs' documents don't show up.
const run = `run-${Date.now()}`;

// The latest cycle each collection has received. Cycles run one at a time,
// so the two only disagree while one half of a batch has arrived and the
// other hasn't.
const collection_a = { name: 'collection_a', latest: null };
const collection_b = { name: 'collection_b', latest: null };
let awaiting = null;
let inconsistentSyncs = 0;

// Resolves once the listen is established with the backend.
function listen(c) {
  return new Promise((ready) => {
    onSnapshot(query(collection(listener, c.name), where('run', '==', run)), (snap) => {
      if (!snap.metadata.fromCache) ready();
      for (const change of snap.docChanges()) {
        c.latest = change.doc.data().cycle;
        log(`  snapshot ${c.name}: cycle ${c.latest} arrived`);
      }
      if (awaiting && collection_a.latest === awaiting.cycle && collection_b.latest === awaiting.cycle) {
        awaiting.resolve();
        awaiting = null;
      }
    });
  });
}

// The violation: a sync event while the two collections disagree, i.e. after
// one half of an atomic batch has been delivered and before the other has.
onSnapshotsInSync(listener, () => {
  const consistent = collection_a.latest === collection_b.latest;
  if (!consistent) inconsistentSyncs++;
  log(
    `  snapshotsInSync() fired  [${collection_a.name}=${collection_a.latest ?? '-'}, ${collection_b.name}=${collection_b.latest ?? '-'}]` +
      (consistent ? '' : '   <-- INCONSISTENT'),
  );
});

// Both listens are established with the backend before the first batch.
await Promise.all([listen(collection_a), listen(collection_b)]);

for (let cycle = 1; cycle <= cycles; cycle++) {
  const arrived = new Promise((resolve) => {
    awaiting = { cycle, resolve };
  });

  // In reconnect mode the batch is committed while the listener is offline,
  // so the whole batch reaches it as one catch-up when it reconnects.
  if (mode === 'reconnect') await disableNetwork(listener);

  const batch = writeBatch(writer);
  batch.set(doc(writer, collection_a.name, `${run}-${cycle}`), { run, cycle });
  batch.set(doc(writer, collection_b.name, `${run}-${cycle}`), { run, cycle });
  await batch.commit();
  log(`cycle ${cycle}: committed one batch to ${collection_a.name} + ${collection_b.name}`);

  if (mode === 'reconnect') await enableNetwork(listener);
  await arrived;
}

console.log('');
console.log(`=== mode=${mode} target=${target} cycles=${cycles} ===`);
console.log(`sync events while the collections disagreed: ${inconsistentSyncs}`);
console.log(`firebase-js-sdk ${SDK_VERSION} on node ${process.version}`);
process.exit(0);
