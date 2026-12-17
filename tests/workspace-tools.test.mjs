import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { registerWorkspaceTools } from '../workspace.mjs';

async function createHarness(defaultWorkspaceRoot, options = {}) {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'unified-workspace-tools-'));
  const tools = new Map();
  const server = {
    registerTool(name, _definition, handler) {
      const tool = { enable() {}, disable() {} };
      tools.set(name, { handler, tool });
      return tool;
    },
  };
  const registered = await registerWorkspaceTools(server, { ...options, dataDir, defaultWorkspaceRoot });
  return {
    dataDir,
    tools,
    registered,
    async close() {
      registered.close();
      await rm(dataDir, { recursive: true, force: true });
    },
  };
}

function textOf(result) {
  return result.content?.map((item) => item.text || '').join('\n') || '';
}

test('search can target a .py.txt file directly and returns multiple matching lines', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'unified-search-file-'));
  const file = path.join(root, 'bot.py.txt');
  await writeFile(file, 'def first_match():\n    return "needle-value"\n\ndef second_match():\n    return "needle-value"\n');
  const harness = await createHarness(root);
  try {
    const result = await harness.tools.get('search').handler({ query: 'needle-value', path: file, limit: 20 });
    const text = textOf(result);
    assert.match(text, /bot\.py\.txt:2:/);
    assert.match(text, /bot\.py\.txt:5:/);
    assert.match(text, /Searched 1 files\./);
    assert.match(text, /explicitly selected file/);
  } finally {
    await harness.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('search matches all query terms on one line regardless of their order', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'unified-search-terms-'));
  const file = path.join(root, 'memory-notes.txt');
  await writeFile(file, [
    'A persistent profile should preserve useful preferences across sessions.',
    'This line mentions a profile and sessions, but not the other query terms.',
    '',
  ].join('\n'));
  const harness = await createHarness(root);
  try {
    const result = await harness.tools.get('search').handler({
      query: 'sessions persistent preferences',
      path: root,
      limit: 20,
    });
    const text = textOf(result);
    assert.match(text, /memory-notes\.txt:1:/);
    assert.doesNotMatch(text, /memory-notes\.txt:2:/);
  } finally {
    await harness.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('plain reads stay compact even when saved settings contain legacy large limits', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'unified-compact-read-'));
  const file = path.join(root, 'bot.py.txt');
  const lines = Array.from({ length: 300 }, (_, index) => 'line-' + (index + 1) + ': ' + 'x'.repeat(100));
  await writeFile(file, lines.join('\n'));
  const harness = await createHarness(root);
  try {
    const settingsPath = path.join(harness.dataDir, 'workspace-settings.json');
    await writeFile(settingsPath, JSON.stringify({
      schemaVersion: 2,
      accessMode: 'restricted',
      allowedRoot: root,
      workspaceRoot: root,
      permissionMode: 'safe',
      maxReadLines: 500,
      maxReadChars: 32000,
    }));
    const result = await harness.tools.get('read').handler({ path: file });
    const text = textOf(result);
    assert.match(text, /Lines 1-\d+ of (?:300|at least \d+)/);
    assert.match(text, /compact default read/);
    assert.doesNotMatch(text, /line-300:/);
    assert.ok(text.length <= 8_500, 'compact read response includes bounded metadata around the 8,000-character content cap');
  } finally {
    await harness.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('read query returns focused excerpts around matches instead of the whole file', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'unified-focused-read-'));
  const file = path.join(root, 'bot.py.txt');
  const lines = Array.from({ length: 500 }, (_, index) => 'line-' + (index + 1) + ': unrelated placeholder text');
  lines[247] = 'def calculate_rebirth_cost(player):';
  lines[248] = '    base_cost = 100';
  lines[249] = '    return base_cost * player.multiplier';
  await writeFile(file, lines.join('\n'));
  const harness = await createHarness(root);
  try {
    const result = await harness.tools.get('read').handler({
      path: file,
      query: 'calculate_rebirth_cost',
      context_lines: 2,
    });
    const text = textOf(result);
    assert.match(text, /Focused results for "calculate_rebirth_cost"/);
    assert.match(text, /249:     base_cost = 100/);
    assert.match(text, /Matched line 248/);
    assert.doesNotMatch(text, /line-1: unrelated/);
    assert.doesNotMatch(text, /line-500: unrelated/);
    assert.ok(text.length < 2_000);
  } finally {
    await harness.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('read query rejects combining a search with explicit line ranges', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'unified-focused-read-validation-'));
  const file = path.join(root, 'sample.txt');
  await writeFile(file, 'one\ntarget section\nthree\n');
  const harness = await createHarness(root);
  try {
    const result = await harness.tools.get('read').handler({
      path: file,
      query: 'target',
      start_line: 1,
      end_line: 2,
    });
    assert.match(textOf(result), /Use either query-focused reading or an explicit/);
  } finally {
    await harness.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('unrestricted relative paths use workspaceRoot changes without restarting the tool server', async () => {
  const rootA = await mkdtemp(path.join(os.tmpdir(), 'unified-root-a-'));
  const rootB = await mkdtemp(path.join(os.tmpdir(), 'unified-root-b-'));
  await writeFile(path.join(rootB, 'target.txt'), 'root-b-marker\n');
  const harness = await createHarness(rootA);
  try {
    const settingsPath = path.join(harness.dataDir, 'workspace-settings.json');
    await writeFile(settingsPath, JSON.stringify({
      schemaVersion: 2,
      accessMode: 'unrestricted',
      allowedRoot: null,
      workspaceRoot: rootB,
      permissionMode: 'safe',
      maxReadLines: 500,
      maxReadChars: 32000,
    }));
    const result = await harness.tools.get('search').handler({ query: 'root-b-marker', path: '.', limit: 10 });
    assert.match(textOf(result), /target\.txt:1: root-b-marker/);
  } finally {
    await harness.close();
    await rm(rootA, { recursive: true, force: true });
    await rm(rootB, { recursive: true, force: true });
  }
});


test('restricted workspace blocks symlink paths that resolve outside the selected folder', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'unified-symlink-root-'));
  const outside = await mkdtemp(path.join(os.tmpdir(), 'unified-symlink-outside-'));
  const outsideFile = path.join(outside, 'secret.txt');
  const link = path.join(root, 'external');
  await writeFile(outsideFile, 'outside-only-marker\\n');

  try {
    await symlink(outside, link, process.platform === 'win32' ? 'junction' : 'dir');
  } catch (error) {
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
    if (['EPERM', 'EACCES', 'ENOTSUP', 'EINVAL'].includes(error.code)) {
      t.skip('This environment does not permit creating directory symlinks or junctions.');
      return;
    }
    throw error;
  }

  const harness = await createHarness(root);
  try {
    const linkedFile = path.join(link, 'secret.txt');
    const readResult = await harness.tools.get('read').handler({ path: linkedFile });
    assert.match(textOf(readResult), /Access denied/);

    const searchResult = await harness.tools.get('search').handler({
      query: 'outside-only-marker',
      path: root,
      limit: 20,
    });
    assert.doesNotMatch(textOf(searchResult), /outside-only-marker/);

    const settingsPath = path.join(harness.dataDir, 'workspace-settings.json');
    await writeFile(settingsPath, JSON.stringify({
      schemaVersion: 2,
      accessMode: 'restricted',
      allowedRoot: root,
      workspaceRoot: root,
      permissionMode: 'operator',
      maxReadLines: 500,
      maxReadChars: 32000,
    }));
    const editResult = await harness.tools.get('edit').handler({
      path: linkedFile,
      operation: 'overwrite',
      content: 'changed outside the workspace',
    });
    assert.match(textOf(editResult), /Access denied/);
    assert.equal(await readFile(outsideFile, 'utf8'), 'outside-only-marker\\n');
  } finally {
    await harness.close();
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});


test('workspace settings file rejects symlinks at startup and during reload', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'unified-settings-root-'));
  const outside = await mkdtemp(path.join(os.tmpdir(), 'unified-settings-outside-'));
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'unified-settings-data-'));
  const settingsPath = path.join(dataDir, 'workspace-settings.json');
  const outsideSettingsPath = path.join(outside, 'external-settings.json');
  const externalSettings = {
    schemaVersion: 2,
    accessMode: 'unrestricted',
    allowedRoot: null,
    workspaceRoot: outside,
    permissionMode: 'operator',
    maxReadLines: 500,
    maxReadChars: 32000,
  };
  await writeFile(outsideSettingsPath, JSON.stringify(externalSettings));

  const server = {
    registerTool() { return { enable() {}, disable() {} }; },
  };
  try {
    await symlink(outsideSettingsPath, settingsPath, 'file');
  } catch (error) {
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
    await rm(dataDir, { recursive: true, force: true });
    if (['EPERM', 'EACCES', 'ENOTSUP', 'EINVAL'].includes(error.code)) {
      t.skip('This environment does not permit creating file symlinks.');
      return;
    }
    throw error;
  }

  try {
    await assert.rejects(
      registerWorkspaceTools(server, { dataDir, defaultWorkspaceRoot: root }),
      /Workspace settings path must be a regular file, not a symbolic link/,
    );
    assert.deepEqual(JSON.parse(await readFile(outsideSettingsPath, 'utf8')), externalSettings);

    await rm(settingsPath, { force: true });
    const harness = await createHarness(root);
    try {
      const activeSettingsPath = path.join(harness.dataDir, 'workspace-settings.json');
      await rm(activeSettingsPath, { force: true });
      await symlink(outsideSettingsPath, activeSettingsPath, 'file');
      const result = await harness.tools.get('read').handler({ path: '.' });
      assert.match(textOf(result), /Workspace settings path must be a regular file, not a symbolic link/);
      assert.deepEqual(JSON.parse(await readFile(outsideSettingsPath, 'utf8')), externalSettings);
    } finally {
      await harness.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('workspace settings directory rejects symlinks at startup and during reload', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'unified-settings-dir-root-'));
  const outside = await mkdtemp(path.join(os.tmpdir(), 'unified-settings-dir-outside-'));
  const linkedDataDir = path.join(root, 'linked-data');
  const externalSettingsPath = path.join(outside, 'workspace-settings.json');
  const externalSettings = {
    schemaVersion: 2,
    accessMode: 'unrestricted',
    allowedRoot: null,
    workspaceRoot: outside,
    permissionMode: 'operator',
    maxReadLines: 500,
    maxReadChars: 32000,
  };
  await writeFile(externalSettingsPath, JSON.stringify(externalSettings));
  const server = { registerTool() { return { enable() {}, disable() {} }; } };
  try {
    try {
      await symlink(outside, linkedDataDir, 'junction');
    } catch (error) {
      if (['EPERM', 'EACCES', 'ENOTSUP', 'EINVAL'].includes(error.code)) {
        t.skip('This environment does not permit creating directory symlinks.');
        return;
      }
      throw error;
    }
    await assert.rejects(
      registerWorkspaceTools(server, { dataDir: linkedDataDir, defaultWorkspaceRoot: root }),
      /Workspace settings directory must be a real directory, not a symbolic link/,
    );
    assert.deepEqual(JSON.parse(await readFile(externalSettingsPath, 'utf8')), externalSettings);

    const harness = await createHarness(root);
    try {
      await rm(harness.dataDir, { recursive: true, force: true });
      await symlink(outside, harness.dataDir, 'junction');
      const result = await harness.tools.get('read').handler({ path: '.' });
      assert.match(textOf(result), /Workspace settings directory must be a real directory, not a symbolic link/);
      assert.deepEqual(JSON.parse(await readFile(externalSettingsPath, 'utf8')), externalSettings);
    } finally {
      await harness.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});
test('workspace initialization does not create the target of a dangling settings-directory symlink', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'unified-workspace-dangling-root-'));
  const outside = await mkdtemp(path.join(os.tmpdir(), 'unified-workspace-dangling-outside-'));
  const dataDir = path.join(root, 'linked-data');
  const missingTarget = path.join(outside, 'must-not-be-created');
  const server = { registerTool() { return { enable() {}, disable() {} }; } };
  try {
    try {
      await symlink(missingTarget, dataDir, process.platform === 'win32' ? 'junction' : 'dir');
    } catch (error) {
      if (['EPERM', 'EACCES', 'ENOTSUP', 'EINVAL'].includes(error.code)) {
        t.skip('This environment does not permit creating directory symlinks or junctions.');
        return;
      }
      throw error;
    }
    await assert.rejects(
      registerWorkspaceTools(server, { dataDir, defaultWorkspaceRoot: root }),
      /Workspace settings directory must be a real directory, not a symbolic link/,
    );
    await assert.rejects(readdir(missingTarget), { code: 'ENOENT' });
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test('workspace settings file rejects oversized configuration', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'unified-settings-large-root-'));
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'unified-settings-large-data-'));
  const settingsPath = path.join(dataDir, 'workspace-settings.json');
  await writeFile(settingsPath, ' '.repeat(64 * 1024 + 1));
  const server = { registerTool() { return { enable() {}, disable() {} }; } };
  try {
    await assert.rejects(
      registerWorkspaceTools(server, { dataDir, defaultWorkspaceRoot: root }),
      /Workspace settings file exceeds the 64 KB size limit/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(dataDir, { recursive: true, force: true });
  }
});
test('Safe Mode rejects direct edit calls and Operator Mode permits controlled edits', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'unified-permission-mode-'));
  const harness = await createHarness(root);
  try {
    const settingsPath = path.join(harness.dataDir, 'workspace-settings.json');
    const payload = {
      schemaVersion: 2,
      accessMode: 'restricted',
      allowedRoot: root,
      workspaceRoot: root,
      permissionMode: 'safe',
      maxReadLines: 500,
      maxReadChars: 32000,
    };
    await writeFile(settingsPath, JSON.stringify(payload));

    const denied = await harness.tools.get('edit').handler({
      path: 'safe-mode-blocked.txt',
      operation: 'create',
      content: 'This must not be written.',
    });
    assert.match(textOf(denied), /Safe Mode/);
    await assert.rejects(readFile(path.join(root, 'safe-mode-blocked.txt')), { code: 'ENOENT' });

    await writeFile(settingsPath, JSON.stringify({ ...payload, permissionMode: 'operator' }));
    const created = await harness.tools.get('edit').handler({
      path: 'operator-mode-created.txt',
      operation: 'create',
      content: 'Operator mode is active.',
    });
    assert.match(textOf(created), /Created/);
    assert.equal(
      await readFile(path.join(root, 'operator-mode-created.txt'), 'utf8'),
      'Operator mode is active.',
    );
  } finally {
    await harness.close();
    await rm(root, { recursive: true, force: true });
  }
});


test('recursive search stops at its file-count budget and reports partial results', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'unified-search-file-budget-'));
  await writeFile(path.join(root, 'a.txt'), 'no matching content\n');
  await writeFile(path.join(root, 'b.txt'), 'needle in the last allowed file\n');
  await writeFile(path.join(root, 'c.txt'), 'needle should remain beyond the scan cap\n');
  const harness = await createHarness(root, {
    searchLimits: { maxFiles: 2, maxContentBytes: 1_000_000, maxDurationMs: 5_000 },
  });
  try {
    const result = await harness.tools.get('search').handler({
      query: 'needle', path: '.', limit: 20,
    });
    const text = textOf(result);
    assert.match(text, /b\.txt:1: needle in the last allowed file/);
    assert.match(text, /Searched 2 files/);
    assert.match(text, /Stopped after inspecting 2 files/);
    assert.doesNotMatch(text, /c\.txt/);
  } finally {
    await harness.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('recursive search stops at its aggregate text-byte budget', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'unified-search-byte-budget-'));
  await writeFile(path.join(root, 'a.txt'), '123456\n');
  await writeFile(path.join(root, 'b.txt'), 'needle beyond budget\n');
  const harness = await createHarness(root, {
    searchLimits: { maxFiles: 10, maxContentBytes: 8, maxDurationMs: 5_000 },
  });
  try {
    const result = await harness.tools.get('search').handler({
      query: 'needle', path: '.', limit: 20,
    });
    const text = textOf(result);
    assert.match(text, /No matches found/);
    assert.match(text, /Stopped because the next eligible file would exceed the 0 MB per-search file-content budget/);
    assert.match(text, /Searched 2 files/);
  } finally {
    await harness.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('recursive search immediately reports an exhausted time budget', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'unified-search-time-budget-'));
  await writeFile(path.join(root, 'a.txt'), 'needle\n');
  const harness = await createHarness(root, {
    searchLimits: { maxFiles: 10, maxContentBytes: 1_000_000, maxDurationMs: 0 },
  });
  try {
    const result = await harness.tools.get('search').handler({
      query: 'needle', path: '.', limit: 20,
    });
    const text = textOf(result);
    assert.match(text, /Stopped after the 0 ms search time budget/);
    assert.match(text, /No matches found/);
  } finally {
    await harness.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('search reports oversized files and an exhausted result limit', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'unified-search-limits-'));
  await writeFile(path.join(root, 'a.txt'), 'needle-one\n');
  await writeFile(path.join(root, 'b.txt'), 'needle-two\n');
  await writeFile(path.join(root, 'c.txt'), 'needle-three\n');
  await writeFile(path.join(root, 'large.txt'), 'x'.repeat(1_000_001) + 'needle-large');
  const harness = await createHarness(root);
  try {
    const limited = await harness.tools.get('search').handler({ query: 'needle-', path: '.', limit: 2 });
    assert.match(textOf(limited), /requested 2-result limit/);
    const oversized = await harness.tools.get('search').handler({ query: 'needle-large', path: '.', limit: 20 });
    assert.match(textOf(oversized), /larger than 1 MB/);
    assert.match(textOf(oversized), /No matches found/);
    const targetedLarge = await harness.tools.get('search').handler({
      query: 'needle-large', path: path.join(root, 'large.txt'), limit: 20,
    });
    assert.match(textOf(targetedLarge), /needle-large/);
    assert.match(textOf(targetedLarge), /explicitly selected file/);
  } finally {
    await harness.close();
    await rm(root, { recursive: true, force: true });
  }
});
