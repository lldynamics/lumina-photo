import assert from 'node:assert/strict';
import { test } from 'node:test';
import { captureFileDrop, isFileDrag, readFileDrop, sourceKey } from '../src/lib/fileDrop.ts';

function directory(name: string, ...batches: FileSystemEntry[][]) {
  return {
    name, isDirectory: true,
    createReader() {
      let next = 0;
      return { readEntries: (cb: FileSystemEntriesCallback) => cb(batches[next++] ?? []) };
    },
  } as FileSystemDirectoryEntry;
}

function entry(name: string) {
  return { name, isFile: true, isDirectory: false, file: (cb: FileCallback) => cb(new File(['photo'], name)) } as FileSystemFileEntry;
}

test('only external file drags start an import', () => {
  const drag = (...types: string[]) => isFileDrag({ types });
  assert.ok(drag('Files', 'text/uri-list'));
  assert.ok(!drag('text/plain'));
  assert.ok(!drag('Files', 'application/x-lumina-media-ids'));
  assert.ok(!drag('application/x-lumina-folder', 'Files'));
});

test('drop snapshots survive browser cleanup and keep files alongside multi-batch directories', async () => {
  const folder = directory('Trip', [entry('a.heic'), entry('.DS_Store')], [
    directory('day2', [entry('a.mov')]), directory('.private', [entry('hidden.jpg')]),
  ]);
  const loose = new File(['video'], 'extra.mov');
  const items = [
    { kind: 'file', webkitGetAsEntry: () => folder },
    { kind: 'string' },
    { kind: 'file', webkitGetAsEntry: () => null, getAsFile: () => loose },
  ];
  const roots = captureFileDrop({ items } as unknown as DataTransfer);
  items.length = 0;
  const { files, skipped } = await readFileDrop(roots, new AbortController().signal);
  assert.deepEqual(files.map(sourceKey), ['Trip/a.heic', 'Trip/day2/a.mov', 'extra.mov']);
  assert.deepEqual(skipped, ['Trip/.private/']);
});

test('plain file lists are copied immediately and cancelled directory reads stop', async () => {
  const files = [new File(['a'], 'photo.jpg'), new File(['b'], 'movie.mp4')];
  const captured = captureFileDrop({ files } as unknown as DataTransfer);
  files.length = 0;
  const controller = new AbortController();
  assert.deepEqual((await readFileDrop(captured, controller.signal)).files.map(sourceKey), ['photo.jpg', 'movie.mp4']);
  controller.abort();
  await assert.rejects(readFileDrop([directory('Trip')], controller.signal), { name: 'AbortError' });
});
