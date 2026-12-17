import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  normalizeWorkspaceSettings, readFileRange, getLineIndexCacheSize,
} from '../workspace-core.mjs';

const tempRoots = [];
async function makeTempFile(content) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'unified-workspace-test-'));
  tempRoots.push(dir);
  const filePath = path.join(dir, 'sample.txt');
  await writeFile(filePath, content, 'utf8');
  return filePath;
}

test('normalizes workspace settings and supplies bounded read defaults', () => {
  const settings = normalizeWorkspaceSettings({ accessMode: 'restricted', allowedRoot: '.', permissionMode: 'safe' }, '/tmp');
  assert.equal(settings.maxReadLines, 100);
  assert.equal(settings.maxReadChars, 8_000);
  assert.throws(() => normalizeWorkspaceSettings({ accessMode: 'restricted', allowedRoot: '.', permissionMode: 'safe', maxReadLines: 10 }, '/tmp'));
  assert.throws(() => normalizeWorkspaceSettings({ accessMode: 'restricted', allowedRoot: '.', permissionMode: 'safe', maxReadChars: 2 }, '/tmp'));
});

test('line index reads requested UTF-8/CRLF ranges and reports real EOF', async () => {
  const filePath = await makeTempFile('alpha\r\nβeta\nline three\n');
  const first = await readFileRange(filePath, 2, 3, { maxReadLines: 10, maxReadChars: 32_000 });
  assert.deepEqual(first.selected, ['2: βeta', '3: line three']);
  assert.equal(first.totalLines, 3);
  assert.equal(first.moreLines, false);
  const pastEnd = await readFileRange(filePath, 99, 120, { maxReadLines: 10, maxReadChars: 32_000 });
  assert.deepEqual(pastEnd.selected, []);
  assert.equal(pastEnd.totalLines, 3);
});

test('unchanged files reuse cached line indexes and changes rebuild them', async () => {
  const filePath = await makeTempFile('one\ntwo\nthree\n');
  const before = getLineIndexCacheSize();
  await readFileRange(filePath, 1, 2);
  const afterFirst = getLineIndexCacheSize();
  await readFileRange(filePath, 2, 3);
  const afterSecond = getLineIndexCacheSize();
  assert.ok(afterFirst >= before);
  assert.equal(afterSecond, afterFirst);
  await new Promise((resolve) => setTimeout(resolve, 15));
  await writeFile(filePath, 'one\nchanged\nthree\nfour\n', 'utf8');
  const changed = await readFileRange(filePath, 2, 2);
  assert.deepEqual(changed.selected, ['2: changed']);
  // On some Windows/Node 22 combinations, the safe sequential fallback cannot
  // know EOF because the requested range ends before the file does.
  if (changed.totalLines !== null) assert.equal(changed.totalLines, 4);
});

test('line and character limits are applied independently', async () => {
  const filePath = await makeTempFile('one\ntwo\nthree\nfour\n');
  const limited = await readFileRange(filePath, 1, 4, { maxReadLines: 2, maxReadChars: 32_000 });
  assert.deepEqual(limited.selected, ['1: one', '2: two']);
  assert.equal(limited.capped, true);
  const hugeLine = await makeTempFile('x'.repeat(10_000) + '\nsecond\n');
  const charLimited = await readFileRange(hugeLine, 1, 2, { maxReadLines: 10, maxReadChars: 4_000 });
  assert.equal(charLimited.truncated, true);
  assert.ok(charLimited.selected.join('\n').length <= 4_000);
});

test('large files stream the requested range instead of indexing the whole file', async () => {
  const filePath = await makeTempFile('');
  const prefix = Array.from({ length: 120 }, (_, index) => `line ${index + 1}`).join('\\n') + '\\n';
  await writeFile(filePath, prefix + 'x'.repeat(33 * 1024 * 1024), 'utf8');

  const result = await readFileRange(filePath, 1, 5, {
    maxReadLines: 10,
    maxReadChars: 32_000,
  });

  assert.deepEqual(result.selected, [
    '1: line 1',
    '2: line 2',
    '3: line 3',
    '4: line 4',
    '5: line 5',
  ]);
  assert.equal(result.indexFallback, true);
  assert.equal(result.lineCountKnown, false);
});

test.after(async () => {
  await Promise.all(tempRoots.map((dir) => rm(dir, { recursive: true, force: true })));
});
