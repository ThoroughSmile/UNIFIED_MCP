import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, copyFile, mkdtemp, mkdir, readFile, readdir, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const dataDir = await mkdtemp(path.join(os.tmpdir(), 'unified-memory-test-'));
process.env.UNIFIED_MCP_DATA_DIR = dataDir;
process.env.MEMORY_HOME = path.join(dataDir, 'memory');
const store = await import('../memory-store.mjs');

test('migrates legacy profile files and preserves the active slot', async () => {
  await mkdir(store.MEMORY_FILES_DIR, { recursive: true });
  await writeFile(path.join(store.MEMORY_FILES_DIR, 'Personal.sqlite'), '');
  await writeFile(path.join(store.MEMORY_FILES_DIR, 'Projects.sqlite'), '');
  await writeFile(path.join(store.MEMORY_FILES_DIR, 'Reference.sqlite'), '');
  await writeFile(store.SETTINGS_PATH, JSON.stringify({ schemaVersion: 3, activeMemoryFile: 'Projects.sqlite' }));

  const state = store.initializeMemoryHome();
  assert.equal(state.activeMemoryFile, 'Save File 2.sqlite');
  const migratedSettings = JSON.parse(await readFile(store.SETTINGS_PATH, 'utf8'));
  assert.equal(migratedSettings.activeMemoryFile, 'Save File 2.sqlite');
  assert.equal(store.listMemoryFiles().length, 3);
  assert.deepEqual((await readdir(store.MEMORY_FILES_DIR)).sort(), [
    'Save File 1.sqlite', 'Save File 2.sqlite', 'Save File 3.sqlite',
  ]);
  store.setActiveMemoryFile('Save File 1.sqlite');
});


test('preserves committed SQLite WAL data when migrating a legacy profile name', async () => {
  const currentPath = store.resolveMemoryFile('Save File 1.sqlite');
  const legacyPath = path.join(store.MEMORY_FILES_DIR, 'Personal.sqlite');
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    await rm(currentPath + suffix, { force: true });
    await rm(legacyPath + suffix, { force: true });
  }

  const snapshotDirectory = await mkdtemp(path.join(os.tmpdir(), 'unified-memory-wal-snapshot-'));
  const snapshotDatabase = path.join(snapshotDirectory, 'snapshot.sqlite');
  const snapshotWal = snapshotDatabase + '-wal';
  let db;
  try {
    db = store.openMemoryDatabase(legacyPath);
    db.exec('PRAGMA wal_autocheckpoint=0;');
    const timestamp = new Date().toISOString();
    db.prepare(`INSERT INTO memories (category, scope, title, content, created_at, updated_at, source)
      VALUES (?, ?, ?, ?, ?, ?, ?)`).run(
      'general', '', 'WAL migration preservation', 'Committed data held in the write-ahead log.',
      timestamp, timestamp, 'manual',
    );
    assert.ok((await stat(legacyPath + '-wal')).size > 0, 'the fixture must contain a non-empty WAL file');
    await copyFile(legacyPath, snapshotDatabase);
    await copyFile(legacyPath + '-wal', snapshotWal);
  } finally {
    db?.close();
  }

  try {
    await copyFile(snapshotDatabase, legacyPath);
    await copyFile(snapshotWal, legacyPath + '-wal');
    await rm(legacyPath + '-shm', { force: true });

    store.initializeMemoryHome();
    const migrated = store.listMemories('Save File 1.sqlite');
    const preserved = migrated.find((memory) => memory.title === 'WAL migration preservation');
    assert.ok(preserved, 'committed memory must remain readable after the legacy profile is renamed');
    store.deleteMemory('Save File 1.sqlite', preserved.id);
    assert.equal(
      store.listMemories('Save File 1.sqlite').some((memory) => memory.id === preserved.id),
      false,
      'the migrated WAL fixture must be deleted before subsequent profile tests',
    );
  } finally {
    await rm(snapshotDirectory, { recursive: true, force: true });
    await rm(legacyPath, { force: true });
    await rm(legacyPath + '-wal', { force: true });
    await rm(legacyPath + '-shm', { force: true });
    await rm(legacyPath + '-journal', { force: true });
  }
});


test('resumes an interrupted WAL migration without treating its moved sidecar as a conflict', async () => {
  const currentPath = store.resolveMemoryFile('Save File 1.sqlite');
  const legacyPath = path.join(store.MEMORY_FILES_DIR, 'Personal.sqlite');
  const markerPath = legacyPath + '.migration';
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    await rm(currentPath + suffix, { force: true });
    await rm(legacyPath + suffix, { force: true });
  }
  await rm(markerPath, { force: true });

  const snapshotDirectory = await mkdtemp(path.join(os.tmpdir(), 'unified-memory-interrupted-wal-'));
  const snapshotDatabase = path.join(snapshotDirectory, 'snapshot.sqlite');
  const snapshotWal = snapshotDatabase + '-wal';
  let db;
  try {
    db = store.openMemoryDatabase(legacyPath);
    db.exec('PRAGMA wal_autocheckpoint=0;');
    const timestamp = new Date().toISOString();
    db.prepare(`INSERT INTO memories (category, scope, title, content, created_at, updated_at, source)
      VALUES (?, ?, ?, ?, ?, ?, ?)`).run(
      'general', '', 'Interrupted WAL migration', 'This committed row must survive recovery.',
      timestamp, timestamp, 'manual',
    );
    assert.ok((await stat(legacyPath + '-wal')).size > 0);
    await copyFile(legacyPath, snapshotDatabase);
    await copyFile(legacyPath + '-wal', snapshotWal);
  } finally {
    db?.close();
  }

  try {
    // Recreate a process interruption after the WAL move but before the DB move.
    await copyFile(snapshotDatabase, legacyPath);
    await copyFile(snapshotWal, legacyPath + '-wal');
    await rename(legacyPath + '-wal', currentPath + '-wal');
    await writeFile(markerPath, 'Save File 1.sqlite', { flag: 'wx' });
    store.initializeMemoryHome();

    const recovered = store.listMemories('Save File 1.sqlite')
      .find((memory) => memory.title === 'Interrupted WAL migration');
    assert.ok(recovered, 'the existing destination WAL must be retained and replayed');
    await assert.rejects(stat(markerPath), { code: 'ENOENT' });
    store.deleteMemory('Save File 1.sqlite', recovered.id);
  } finally {
    await rm(snapshotDirectory, { recursive: true, force: true });
    await rm(markerPath, { force: true });
    await rm(legacyPath, { force: true });
    await rm(legacyPath + '-wal', { force: true });
    await rm(legacyPath + '-shm', { force: true });
    await rm(legacyPath + '-journal', { force: true });
  }
});


test('refuses an orphan destination sidecar instead of overwriting it', async () => {
  const currentPath = store.resolveMemoryFile('Save File 1.sqlite');
  const legacyPath = path.join(store.MEMORY_FILES_DIR, 'Personal.sqlite');
  const markerPath = legacyPath + '.migration';
  const snapshotDirectory = await mkdtemp(path.join(os.tmpdir(), 'unified-memory-orphan-sidecar-'));
  const suffixes = ['', '-wal', '-shm', '-journal'];
  const moved = [];

  try {
    // Preserve the real active profile while creating an isolated name conflict.
    for (const suffix of suffixes) {
      const originalPath = currentPath + suffix;
      const backupPath = path.join(snapshotDirectory, 'profile' + (suffix || '.sqlite'));
      try {
        await stat(originalPath);
        await rename(originalPath, backupPath);
        moved.push({ originalPath, backupPath });
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
      await rm(legacyPath + suffix, { force: true });
    }
    await rm(markerPath, { force: true });
    await writeFile(legacyPath, '');
    await writeFile(currentPath + '-wal', 'unrelated destination sidecar');

    assert.throws(() => store.initializeMemoryHome(), /already exists/);
    assert.equal(await readFile(currentPath + '-wal', 'utf8'), 'unrelated destination sidecar');
    assert.equal(await stat(legacyPath).then((info) => info.isFile()), true);
  } finally {
    for (const suffix of suffixes) {
      await rm(currentPath + suffix, { force: true });
      await rm(legacyPath + suffix, { force: true });
    }
    await rm(markerPath, { force: true });
    for (const { originalPath, backupPath } of moved) {
      await rename(backupPath, originalPath);
    }
    await rm(snapshotDirectory, { recursive: true, force: true });
  }
});


test('memory storage directories and files use private POSIX permissions', async (t) => {
  if (process.platform === 'win32') {
    t.skip('Windows uses inherited account ACLs.');
    return;
  }
  await chmod(dataDir, 0o755);
  store.initializeMemoryHome();
  const directoryModes = await Promise.all([
    stat(dataDir),
    stat(store.MEMORY_HOME),
    stat(store.MEMORY_FILES_DIR),
  ]);
  for (const info of directoryModes) assert.equal(info.mode & 0o077, 0);
  const fileModes = await Promise.all([
    stat(store.SETTINGS_PATH),
    stat(store.resolveMemoryFile('Save File 1.sqlite')),
  ]);
  for (const info of fileModes) assert.equal(info.mode & 0o077, 0);
});
test('memory settings write does not follow a predictable temp-file symlink', async (t) => {
  const outsideDirectory = await mkdtemp(path.join(os.tmpdir(), 'unified-memory-temp-outside-'));
  const outsideFile = path.join(outsideDirectory, 'outside-settings.txt');
  const predictableTemp = `${store.SETTINGS_PATH}.${process.pid}.tmp`;
  const originalSettings = await readFile(store.SETTINGS_PATH, 'utf8');
  await writeFile(outsideFile, 'outside settings remain untouched');
  try {
    await symlink(outsideFile, predictableTemp, 'file');
  } catch (error) {
    await rm(outsideDirectory, { recursive: true, force: true });
    if (['EPERM', 'EACCES', 'ENOTSUP', 'EINVAL'].includes(error.code)) {
      t.skip('This environment does not permit creating file symlinks.');
      return;
    }
    throw error;
  }
  try {
    store.writeSettings({ activeMemoryFile: 'Save File 3.sqlite' });
    assert.equal(await readFile(outsideFile, 'utf8'), 'outside settings remain untouched');
    assert.equal(store.readSettings().activeMemoryFile, 'Save File 3.sqlite');
  } finally {
    await rm(predictableTemp, { force: true });
    await writeFile(store.SETTINGS_PATH, originalSettings, 'utf8');
    await rm(outsideDirectory, { recursive: true, force: true });
  }
});

test('memory settings file rejects symbolic links', async (t) => {
  const settingsPath = store.SETTINGS_PATH;
  const backupPath = settingsPath + '.original-test-settings';
  const outsideDir = await mkdtemp(path.join(os.tmpdir(), 'unified-memory-settings-outside-'));
  const outsideFile = path.join(outsideDir, 'settings.json');
  await writeFile(outsideFile, JSON.stringify({ schemaVersion: 3, activeMemoryFile: 'Save File 1.sqlite' }));

  await rename(settingsPath, backupPath);
  try {
    await symlink(outsideFile, settingsPath, 'file');
  } catch (error) {
    await rename(backupPath, settingsPath);
    await rm(outsideDir, { recursive: true, force: true });
    if (['EPERM', 'EACCES', 'ENOTSUP', 'EINVAL'].includes(error.code)) {
      t.skip('This environment does not permit creating file symlinks.');
      return;
    }
    throw error;
  }

  try {
    assert.throws(() => store.readSettings(), /must be a regular file/);
    assert.throws(
      () => store.writeSettings({ activeMemoryFile: 'Save File 1.sqlite' }),
      /must be a regular file/,
    );
    assert.equal(
      JSON.parse(await readFile(outsideFile, 'utf8')).activeMemoryFile,
      'Save File 1.sqlite',
    );
  } finally {
    await rm(settingsPath, { force: true });
    await rename(backupPath, settingsPath);
    await rm(outsideDir, { recursive: true, force: true });
  }
});

test('memory settings reject oversized configuration', async () => {
  const original = await readFile(store.SETTINGS_PATH);
  try {
    await writeFile(store.SETTINGS_PATH, ' '.repeat(64 * 1024 + 1));
    assert.throws(() => store.readSettings(), /memory settings file exceeds the 64 KB size limit/);
    assert.throws(
      () => store.writeSettings({ activeMemoryFile: 'Save File 1.sqlite' }),
      /memory settings file exceeds the 64 KB size limit/,
    );
  } finally {
    await writeFile(store.SETTINGS_PATH, original);
  }
});
test('memory initialization rejects a symlinked UNIFIED_MCP_DATA_DIR', async (t) => {
  const backupDirectory = dataDir + '.original-test-data';
  const outsideDirectory = await mkdtemp(path.join(os.tmpdir(), 'unified-memory-data-outside-'));
  await rename(dataDir, backupDirectory);
  try {
    try {
      await symlink(outsideDirectory, dataDir, process.platform === 'win32' ? 'junction' : 'dir');
    } catch (error) {
      if (['EPERM', 'EACCES', 'ENOTSUP', 'EINVAL'].includes(error.code)) {
        t.skip('This environment does not permit creating directory symlinks or junctions.');
        return;
      }
      throw error;
    }
    assert.throws(
      () => store.initializeMemoryHome(),
      /memory data directory must be a real directory, not a symbolic link/,
    );
    assert.deepEqual(await readdir(outsideDirectory), []);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
    await rename(backupDirectory, dataDir);
    await rm(outsideDirectory, { recursive: true, force: true });
  }
});
test('memory initialization does not create the target of a dangling MEMORY_HOME symlink', async (t) => {
  const memoryHome = store.MEMORY_HOME;
  const backupDirectory = memoryHome + '.original-test-dangling-home';
  const outsideDirectory = await mkdtemp(path.join(os.tmpdir(), 'unified-memory-dangling-home-'));
  const missingTarget = path.join(outsideDirectory, 'must-not-be-created');
  await rename(memoryHome, backupDirectory);
  try {
    try {
      await symlink(missingTarget, memoryHome, process.platform === 'win32' ? 'junction' : 'dir');
    } catch (error) {
      await rename(backupDirectory, memoryHome);
      await rm(outsideDirectory, { recursive: true, force: true });
      if (['EPERM', 'EACCES', 'ENOTSUP', 'EINVAL'].includes(error.code)) {
        t.skip('This environment does not permit creating directory symlinks or junctions.');
        return;
      }
      throw error;
    }
    assert.throws(
      () => store.initializeMemoryHome(),
      /memory home must be a real directory, not a symbolic link/,
    );
    await assert.rejects(readdir(missingTarget), { code: 'ENOENT' });
  } finally {
    await rm(memoryHome, { recursive: true, force: true });
    await rename(backupDirectory, memoryHome);
    await rm(outsideDirectory, { recursive: true, force: true });
  }
});

test('memory initialization does not create the target of a dangling MemoryFiles symlink', async (t) => {
  const profileDirectory = store.MEMORY_FILES_DIR;
  const backupDirectory = profileDirectory + '.original-test-dangling-files';
  const outsideDirectory = await mkdtemp(path.join(os.tmpdir(), 'unified-memory-dangling-files-'));
  const missingTarget = path.join(outsideDirectory, 'must-not-be-created');
  await rename(profileDirectory, backupDirectory);
  try {
    try {
      await symlink(missingTarget, profileDirectory, process.platform === 'win32' ? 'junction' : 'dir');
    } catch (error) {
      await rename(backupDirectory, profileDirectory);
      await rm(outsideDirectory, { recursive: true, force: true });
      if (['EPERM', 'EACCES', 'ENOTSUP', 'EINVAL'].includes(error.code)) {
        t.skip('This environment does not permit creating directory symlinks or junctions.');
        return;
      }
      throw error;
    }
    assert.throws(
      () => store.initializeMemoryHome(),
      /MemoryFiles location must be a real directory, not a symbolic link/,
    );
    await assert.rejects(readdir(missingTarget), { code: 'ENOENT' });
  } finally {
    await rm(profileDirectory, { recursive: true, force: true });
    await rename(backupDirectory, profileDirectory);
    await rm(outsideDirectory, { recursive: true, force: true });
  }
});

test('memory initialization rejects a symlinked MEMORY_HOME directory', async (t) => {
  const memoryHome = store.MEMORY_HOME;
  const backupDirectory = memoryHome + '.original-test-home';
  const outsideDirectory = await mkdtemp(path.join(os.tmpdir(), 'unified-memory-home-outside-'));
  await rename(memoryHome, backupDirectory);
  try {
    try {
      await symlink(outsideDirectory, memoryHome, process.platform === 'win32' ? 'junction' : 'dir');
    } catch (error) {
      if (['EPERM', 'EACCES', 'ENOTSUP', 'EINVAL'].includes(error.code)) {
        t.skip('This environment does not permit creating directory symlinks or junctions.');
        return;
      }
      throw error;
    }
    assert.throws(
      () => store.initializeMemoryHome(),
      /memory home must be a real directory, not a symbolic link/,
    );
    assert.deepEqual(await readdir(outsideDirectory), []);
  } finally {
    await rm(memoryHome, { recursive: true, force: true });
    await rename(backupDirectory, memoryHome);
    await rm(outsideDirectory, { recursive: true, force: true });
  }
});

test('memory database rejects symbolic-link sidecars', async (t) => {
  const outsideDirectory = await mkdtemp(path.join(os.tmpdir(), 'unified-memory-sidecar-outside-'));
  const outsideFile = path.join(outsideDirectory, 'external-sidecar');
  const dbPath = store.resolveMemoryFile('sidecar-test.sqlite');
  const sidecarPath = `${dbPath}-wal`;
  await writeFile(outsideFile, 'external sidecar must remain untouched');
  try {
    await symlink(outsideFile, sidecarPath, 'file');
  } catch (error) {
    await rm(outsideDirectory, { recursive: true, force: true });
    if (['EPERM', 'EACCES', 'ENOTSUP', 'EINVAL'].includes(error.code)) {
      t.skip('This environment does not permit creating file symlinks.');
      return;
    }
    throw error;
  }
  try {
    assert.throws(
      () => store.openMemoryDatabase(dbPath),
      /Memory database and sidecar files must be regular files/,
    );
    assert.equal(await readFile(outsideFile, 'utf8'), 'external sidecar must remain untouched');
  } finally {
    await rm(sidecarPath, { force: true });
    await rm(outsideDirectory, { recursive: true, force: true });
  }
});

test('memory initialization rejects a symlinked MemoryFiles directory', async (t) => {
  const profileDirectory = store.MEMORY_FILES_DIR;
  const backupDirectory = profileDirectory + '.original-test-directory';
  const outsideDirectory = await mkdtemp(path.join(os.tmpdir(), 'unified-memory-files-outside-'));

  await rename(profileDirectory, backupDirectory);
  let linkCreated = false;
  try {
    await symlink(outsideDirectory, profileDirectory, process.platform === 'win32' ? 'junction' : 'dir');
    linkCreated = true;
  } catch (error) {
    await rename(backupDirectory, profileDirectory);
    await rm(outsideDirectory, { recursive: true, force: true });
    if (['EPERM', 'EACCES', 'ENOTSUP', 'EINVAL'].includes(error.code)) {
      t.skip('This environment does not permit creating directory symlinks or junctions.');
      return;
    }
    throw error;
  }

  try {
    assert.throws(
      () => store.initializeMemoryHome(),
      /MemoryFiles location must be a real directory/,
    );
  } finally {
    if (linkCreated) await rm(profileDirectory, { recursive: true, force: true });
    await rename(backupDirectory, profileDirectory);
    await rm(outsideDirectory, { recursive: true, force: true });
  }
});

test('memory profile resolver rejects symlinks inside the profile folder', async (t) => {
  const outsideDir = await mkdtemp(path.join(os.tmpdir(), 'unified-memory-outside-'));
  const outsideFile = path.join(outsideDir, 'outside.sqlite');
  const linkPath = path.join(store.MEMORY_FILES_DIR, 'linked-profile.sqlite');
  await writeFile(outsideFile, 'not a memory database');

  try {
    await symlink(outsideFile, linkPath, 'file');
  } catch (error) {
    await rm(outsideDir, { recursive: true, force: true });
    if (['EPERM', 'EACCES', 'ENOTSUP', 'EINVAL'].includes(error.code)) {
      t.skip('This environment does not permit creating file symlinks.');
      return;
    }
    throw error;
  }

  try {
    assert.throws(
      () => store.resolveMemoryFile('linked-profile.sqlite'),
      /cannot be symbolic links/,
    );
    assert.equal(await readFile(outsideFile, 'utf8'), 'not a memory database');
  } finally {
    await rm(linkPath, { force: true });
    await rm(outsideDir, { recursive: true, force: true });
  }
});

test('remember updates an existing identity instead of duplicating it', () => {
  const fileName = store.getActiveMemory().fileName;
  const first = store.saveMemory({ fileName, category: 'project', scope: 'AdventureBot', title: 'Rebirth mechanics', content: 'Base cost is 100 gold.' });
  const second = store.saveMemory({ fileName, category: 'project', scope: 'AdventureBot', title: 'Rebirth mechanics', content: 'Base cost is 100 gold; multiplier is 1.5.' });
  assert.equal(first.saved, 'created');
  assert.equal(second.saved, 'updated');
  const matching = store.listMemories(fileName).filter((memory) =>
    memory.category === 'project'
    && memory.scope === 'AdventureBot'
    && memory.title === 'Rebirth mechanics'
  );
  assert.equal(matching.length, 1);
});

test('FTS recall finds relevant memories and respects category and limit', () => {
  const fileName = store.getActiveMemory().fileName;
  store.saveMemory({ fileName, category: 'general', scope: '', title: 'Cooking notes', content: 'Use paprika and cumin.' });
  store.saveMemory({ fileName, category: 'project', scope: 'AdventureBot', title: 'Rebirth formula', content: 'The rebirth cost multiplier is one point five.' });
  const results = store.listMemoriesForModel('rebirth formul', 'project', 1);
  assert.equal(results.memories.length, 1);
  assert.equal(results.memories[0].title, 'Rebirth formula');
});

test('recall prioritizes entries matching every query term before partial matches', () => {
  const fileName = store.getActiveMemory().fileName;
  store.saveMemory({ fileName, category: 'general', scope: 'Runtime', title: 'Complete LM Studio notes', content: 'LM Studio requires token authentication for the local server.' });
  store.saveMemory({ fileName, category: 'general', scope: 'Runtime', title: 'Partial LM Studio notes', content: 'LM Studio serves local models.' });
  const results = store.listMemoriesForModel('LM Studio authentication', 'general', 5).memories;
  assert.equal(results[0].title, 'Complete LM Studio notes');
  assert.ok(results.some((item) => item.title === 'Partial LM Studio notes'));
});

test('automatic memories retain provenance and do not downgrade manually curated entries', () => {
  const fileName = store.getActiveMemory().fileName;
  const input = {
    fileName,
    category: 'general',
    scope: 'user-profile',
    title: 'Interaction preferences',
    content: 'Prefers concise explanations with concrete technical steps.',
  };
  store.saveMemoryForModel({ ...input, source: 'automatic' });
  assert.equal(store.listMemories(fileName).find((item) => item.title === input.title).source, 'automatic');
  store.saveMemory({ ...input, content: 'User reviewed and confirmed these preferences.', source: 'manual' });
  store.saveMemoryForModel({ ...input, content: 'Updated preference summary from a later chat.', source: 'automatic' });
  assert.equal(store.listMemories(fileName).find((item) => item.title === input.title).source, 'manual');
});

test('profile memories are surfaced first in a new-chat overview', () => {
  const fileName = store.getActiveMemory().fileName;
  store.saveMemory({
    fileName, category: 'general', scope: 'user-profile',
    title: 'Communication preferences', content: 'Prefers direct, actionable explanations.',
  });
  store.saveMemory({
    fileName, category: 'general', scope: 'user-profile',
    title: 'Stable context', content: 'Works on a long-running local AI workspace project.',
  });
  for (let index = 0; index < 5; index += 1) {
    store.saveMemory({
      fileName, category: 'general', scope: 'Recent notes',
      title: `Recent general note ${index}`, content: 'Recent conversation detail.',
    });
  }
  const overview = store.listMemoriesForModel('', undefined, 2).memories;
  assert.deepEqual(overview.map((memory) => memory.title), [
    'Communication preferences',
    'Stable context',
  ]);
});

test('the existing remember tool supports automatic capture without adding another tool', async () => {
  const { registerMemoryTools } = await import('../memory.mjs');
  const tools = new Map();
  registerMemoryTools({
    registerTool(name, definition, handler) {
      tools.set(name, { definition, handler });
      return { enable() {}, disable() {} };
    },
  });
  assert.deepEqual([...tools.keys()].sort(), ['recall', 'remember']);
  const input = {
    category: 'general',
    scope: 'user-profile',
    title: 'Durable communication preference',
    content: 'Prefers actionable, privacy-conscious technical guidance.',
    capture_mode: 'automatic',
  };
  const result = await tools.get('remember').handler(input);
  const fileName = store.getActiveMemory().fileName;
  assert.equal(store.listMemories(fileName).find((item) => item.title === input.title).source, 'automatic');
  assert.match(result.content.map((item) => item.text || '').join('\n'), /Automatically saved memory/);
});

test('memory copy preserves entries and skips duplicates', () => {
  const source = store.getActiveMemory().fileName;
  const destination = 'Save File 2.sqlite';
  const row = store.listMemories(source).find((item) => item.title === 'Rebirth formula');
  const first = store.copyMemories(source, destination, [row.id]);
  const second = store.copyMemories(source, destination, [row.id]);
  assert.deepEqual(first, { copied: 1, skipped: 0, total: 1 });
  assert.deepEqual(second, { copied: 0, skipped: 1, total: 1 });
});

test('active profile can be switched and the model-facing save follows it', () => {
  store.setActiveMemoryFile('Save File 2.sqlite');
  const saved = store.saveMemoryForModel({ category: 'progress', scope: 'Test', title: 'Active profile', content: 'This is saved to the selected profile.' });
  assert.equal(saved.fileName, 'Save File 2.sqlite');
  assert.equal(store.getActiveMemory().fileName, 'Save File 2.sqlite');
  assert.equal(store.listMemories(saved.fileName).length, 2);
});

test.after(async () => {
  await rm(dataDir, { recursive: true, force: true });
});
