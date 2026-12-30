import { parentPort, workerData } from 'node:worker_threads';
import { chmod } from 'node:fs/promises';
import { copyDatabase, imageIdentity, inspectDatabase, verifyOrRestore } from './snapshotFormat.mjs';

const { source, destination, directory } = workerData;
if (directory) {
  parentPort.postMessage(await verifyOrRestore(directory, destination));
} else {
  if (source) copyDatabase(source, destination);
  await chmod(destination, 0o600);
  const fingerprint = await imageIdentity(destination);
  parentPort.postMessage({ fingerprint, ...await inspectDatabase(destination) });
}
