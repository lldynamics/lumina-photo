import { parentPort, workerData } from 'node:worker_threads';

if (workerData.source) {
  const { register } = await import('tsx/esm/api');
  register();
}
const { workerRootAvailable } = await import('./libraryRoots.js');
const { sharedFolderIdentity } = await import('./osTrash.js');

// Use exactly the same mount and path checks as the initial open, including
// volume changes, intermediate symlinks, and inode reuse after replacement.
parentPort.on('message', ({ id, root, rootIdentity, folder, folderIdentity, devices }) => {
  const valid =
    !!folderIdentity &&
    workerRootAvailable(root, rootIdentity, devices) &&
    sharedFolderIdentity(root, folder) === folderIdentity;
  parentPort.postMessage({ id, valid });
});
