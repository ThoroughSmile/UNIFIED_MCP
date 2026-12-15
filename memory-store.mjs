import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import {
  chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync,
  statSync, writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.resolve(process.env.UNIFIED_MCP_DATA_DIR || path.join(MODULE_DIR, 'data'));
export const MEMORY_HOME = path.resolve(process.env.MEMORY_HOME || path.join(DATA_DIR, 'memory'));
export const MEMORY_FILES_DIR = path.join(MEMORY_HOME, 'MemoryFiles');
export const SETTINGS_PATH = path.join(MEMORY_HOME, 'memory-settings.json');

export const DEFAULT_MEMORY_FILES = [
  { label: 'Save File 1', fileName: 'Save File 1.sqlite' },
  { label: 'Save File 2', fileName: 'Save File 2.sqlite' },
  { label: 'Save File 3', fileName: 'Save File 3.sqlite' },
];

const LEGACY_MEMORY_FILES = [
  ['Personal.sqlite', 'Save File 1.sqlite'],
  ['Projects.sqlite', 'Save File 2.sqlite'],
  ['Reference.sqlite', 'Save File 3.sqlite'],
];

function migrateLegacyMemoryFiles() {
  for (const [legacyName, currentName] of LEGACY_MEMORY_FILES) {
    const legacyPath = path.join(MEMORY_FILES_DIR, legacyName);
    const currentPath = path.join(MEMORY_FILES_DIR, currentName);
    const markerPath = legacyPath + ".migration";
    const legacyExists = existsSync(legacyPath);
    const currentExists = existsSync(currentPath);
    const markerExists = existsSync(markerPath);

    if (!legacyExists) {
      if (markerExists) {
        const markerInfo = lstatSync(markerPath);
        if (markerInfo.isSymbolicLink() || !markerInfo.isFile()
          || readFileSync(markerPath, "utf8") !== currentName || !currentExists) {
          throw new Error(`Cannot safely recover the legacy memory migration for "${legacyName}".`);
        }
        // The main database was already moved; only marker cleanup remained.
        rmSync(markerPath);
      }
      continue;
    }

    // An existing current database is never replaced. A marker plus both
    // databases indicates a conflict, not a completed migration.
    if (currentExists) {
      if (markerExists) {
        throw new Error(`Cannot recover migration for "${legacyName}" because "${currentName}" already exists.`);
      }
      continue;
    }

    if (markerExists) {
      const markerInfo = lstatSync(markerPath);
      if (markerInfo.isSymbolicLink() || !markerInfo.isFile()
        || readFileSync(markerPath, "utf8") !== currentName) {
        throw new Error(`Cannot safely recover the legacy memory migration for "${legacyName}".`);
      }
    } else {
      // Refuse orphan destination sidecars before recording our intent. Once
      // the marker exists, missing source sidecars with matching destinations
      // are known to have been moved by an earlier interrupted attempt.
      for (const suffix of ["-wal", "-shm", "-journal"]) {
        if (existsSync(currentPath + suffix)) {
          throw new Error(
            `Cannot migrate legacy memory file "${legacyName}" because "${path.basename(currentPath + suffix)}" already exists.`,
          );
        }
      }
      writeFileSync(markerPath, currentName, { encoding: "utf8", flag: "wx", mode: 0o600 });
    }

    // Move SQLite sidecars before the main database. In WAL mode, committed
    // transactions may still live in the -wal file and are not in the DB file.
    // The marker makes this operation resumable if startup is interrupted.
    for (const suffix of ["-wal", "-shm", "-journal"]) {
      const legacySidecar = legacyPath + suffix;
      const currentSidecar = currentPath + suffix;
      const hasLegacySidecar = existsSync(legacySidecar);
      const hasCurrentSidecar = existsSync(currentSidecar);
      if (hasLegacySidecar && hasCurrentSidecar) {
        throw new Error(
          `Cannot migrate legacy memory file "${legacyName}" because "${path.basename(currentSidecar)}" already exists.`,
        );
      }
      if (hasLegacySidecar) renameSync(legacySidecar, currentSidecar);
    }
    renameSync(legacyPath, currentPath);
    rmSync(markerPath);
  }
}

const VALID_CATEGORIES = new Set(['general', 'project', 'progress']);
const now = () => new Date().toISOString();
let fts5Available = true;

export function cleanText(value, label, maxLength) {
  const text = String(value ?? '').trim();
  if (!text) throw new Error(`${label} is required.`);
  if (text.length > maxLength) throw new Error(`${label} must be ${maxLength} characters or fewer.`);
  return text;
}

export function validateMemoryFileName(fileName) {
  if (typeof fileName !== 'string' || !fileName.trim()) throw new Error('Choose a memory file.');
  const base = path.basename(fileName);
  if (base !== fileName || !/^[\p{L}\p{N} _().-]+\.sqlite$/u.test(base)) {
    throw new Error('Memory files must be .sqlite files stored in the MemoryFiles folder.');
  }
  return base;
}

export function sanitizeFileLabel(label) {
  const clean = cleanText(label, 'Memory file name', 70)
    .replace(/\.sqlite$/i, '').replace(/[\\/:*?"<>|]/g, ' ')
    .replace(/\s+/g, ' ').replace(/[. ]+$/g, '').trim();
  if (!clean) throw new Error('Enter a valid memory file name.');
  return `${clean}.sqlite`;
}

function assertMemoryDataDirectory() {
  const info = lstatSync(DATA_DIR);
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new Error('The memory data directory must be a real directory, not a symbolic link.');
  }
  return path.resolve(DATA_DIR);
}

function assertMemoryHomeDirectory() {
  assertMemoryDataDirectory();
  const info = lstatSync(MEMORY_HOME);
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new Error('The memory home must be a real directory, not a symbolic link.');
  }
  return path.resolve(MEMORY_HOME);
}

function restrictDirectoryPermissions(directory) {
  if (process.platform !== 'win32') chmodSync(directory, 0o700);
}

function restrictMemoryFilePermissions(filePath) {
  if (process.platform === 'win32') return;
  const info = lstatSync(filePath);
  if (info.isSymbolicLink() || !info.isFile()) {
    throw new Error('Memory data files must remain regular files, not symbolic links.');
  }
  chmodSync(filePath, 0o600);
}

function ensureDirectoryExistsWithoutFollowingLink(directory) {
  try {
    lstatSync(directory);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    mkdirSync(directory, { recursive: true });
  }
}

function ensureMemoryDirectories() {
  ensureDirectoryExistsWithoutFollowingLink(DATA_DIR);
  assertMemoryDataDirectory();
  restrictDirectoryPermissions(DATA_DIR);
  ensureDirectoryExistsWithoutFollowingLink(MEMORY_HOME);
  assertMemoryHomeDirectory();
  restrictDirectoryPermissions(MEMORY_HOME);
}

function assertMemoryFilesDirectory() {
  assertMemoryHomeDirectory();
  const info = lstatSync(MEMORY_FILES_DIR);
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new Error('The MemoryFiles location must be a real directory, not a symbolic link.');
  }
  return path.resolve(MEMORY_FILES_DIR);
}

export function resolveMemoryFile(fileName) {
  const safeName = validateMemoryFileName(fileName);
  const root = assertMemoryFilesDirectory();
  const resolved = path.resolve(root, safeName);
  const relative = path.relative(root, resolved);
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error('The selected memory file is outside the MemoryFiles folder.');
  }
  try {
    const info = lstatSync(resolved);
    if (info.isSymbolicLink()) {
      throw new Error('Memory profile files cannot be symbolic links.');
    }
    if (!info.isFile()) {
      throw new Error('The selected memory profile is not a regular file.');
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  return resolved;
}

function assertMemorySettingsFile() {
  assertMemoryHomeDirectory();
  try {
    const info = lstatSync(SETTINGS_PATH);
    if (info.isSymbolicLink() || !info.isFile()) {
      throw new Error('The memory settings file must be a regular file, not a symbolic link.');
    }
    if (info.size > 64 * 1024) {
      throw new Error('The memory settings file exceeds the 64 KB size limit.');
    }
    restrictMemoryFilePermissions(SETTINGS_PATH);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

export function readSettings() {
  ensureMemoryDirectories();
  assertMemorySettingsFile();
  if (!existsSync(SETTINGS_PATH)) {
    const initial = { schemaVersion: 3, activeMemoryFile: DEFAULT_MEMORY_FILES[0].fileName };
    writeSettings(initial);
    return initial;
  }
  let settings;
  try { settings = JSON.parse(readFileSync(SETTINGS_PATH, 'utf8')); }
  catch (error) { throw new Error(`Cannot read memory settings: ${error.message}`); }
  const legacyNames = new Map(LEGACY_MEMORY_FILES);
  const activeMemoryFile = legacyNames.get(settings.activeMemoryFile) || settings.activeMemoryFile;
  if (activeMemoryFile !== settings.activeMemoryFile) {
    return writeSettings({ activeMemoryFile });
  }
  return { schemaVersion: 3, activeMemoryFile: validateMemoryFileName(activeMemoryFile) };
}

export function writeSettings(settings) {
  const activeMemoryFile = validateMemoryFileName(settings.activeMemoryFile);
  ensureMemoryDirectories();
  assertMemorySettingsFile();
  const payload = `${JSON.stringify({ schemaVersion: 3, activeMemoryFile }, null, 2)}\n`;
  const temp = `${SETTINGS_PATH}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(temp, payload, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
  try { renameSync(temp, SETTINGS_PATH); }
  catch {
    assertMemorySettingsFile();
    writeFileSync(SETTINGS_PATH, payload, 'utf8');
    rmSync(temp, { force: true });
  }
  restrictMemoryFilePermissions(SETTINGS_PATH);
  return { schemaVersion: 3, activeMemoryFile };
}

function ensureFts(db) {
  const exists = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='memory_fts'").get());
  db.exec(`
    CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(
      category, scope, title, content,
      content='memories', content_rowid='id',
      tokenize='unicode61 remove_diacritics 2'
    );
    CREATE TRIGGER IF NOT EXISTS memories_ai AFTER INSERT ON memories BEGIN
      INSERT INTO memory_fts(rowid, category, scope, title, content)
      VALUES (new.id, new.category, new.scope, new.title, new.content);
    END;
    CREATE TRIGGER IF NOT EXISTS memories_ad AFTER DELETE ON memories BEGIN
      INSERT INTO memory_fts(memory_fts, rowid, category, scope, title, content)
      VALUES ('delete', old.id, old.category, old.scope, old.title, old.content);
    END;
    CREATE TRIGGER IF NOT EXISTS memories_au AFTER UPDATE ON memories BEGIN
      INSERT INTO memory_fts(memory_fts, rowid, category, scope, title, content)
      VALUES ('delete', old.id, old.category, old.scope, old.title, old.content);
      INSERT INTO memory_fts(rowid, category, scope, title, content)
      VALUES (new.id, new.category, new.scope, new.title, new.content);
    END;
  `);
  if (!exists) db.exec("INSERT INTO memory_fts(memory_fts) VALUES ('rebuild');");
}

export function openMemoryDatabase(filePath) {
  const root = assertMemoryFilesDirectory();
  const resolvedPath = path.resolve(filePath);
  if (path.dirname(resolvedPath) !== root) {
    throw new Error('Memory databases must be opened directly from the MemoryFiles directory.');
  }
  for (const candidate of [
    resolvedPath,
    `${resolvedPath}-wal`,
    `${resolvedPath}-shm`,
    `${resolvedPath}-journal`,
  ]) {
    try {
      const info = lstatSync(candidate);
      if (info.isSymbolicLink() || !info.isFile()) {
        throw new Error('Memory database and sidecar files must be regular files, not symbolic links.');
      }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  const db = new DatabaseSync(resolvedPath);
  restrictMemoryFilePermissions(resolvedPath);
  db.exec('PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON; PRAGMA synchronous=NORMAL; PRAGMA journal_mode=WAL; PRAGMA temp_store=MEMORY;');
  db.exec(`
    CREATE TABLE IF NOT EXISTS memories (
      id INTEGER PRIMARY KEY,
      category TEXT NOT NULL CHECK (category IN ('general', 'project', 'progress')),
      scope TEXT NOT NULL DEFAULT '',
      title TEXT NOT NULL COLLATE NOCASE,
      content TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      source TEXT NOT NULL DEFAULT 'manual' CHECK (source IN ('manual', 'automatic')),
      UNIQUE (category, scope, title)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS idx_memories_updated ON memories(updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_memories_category ON memories(category, updated_at DESC);
  `);
  const memoryColumns = new Set(db.prepare('PRAGMA table_info(memories)').all().map((column) => column.name));
  if (!memoryColumns.has('source')) {
    db.exec("ALTER TABLE memories ADD COLUMN source TEXT NOT NULL DEFAULT 'manual' CHECK (source IN ('manual', 'automatic'));");
  }
  try {
    ensureFts(db);
    fts5Available = true;
  } catch (error) {
    fts5Available = false;
    if (!String(error.message).toLowerCase().includes('fts5')) {
      db.close();
      throw error;
    }
  }
  return db;
}

export function initializeMemoryHome() {
  ensureMemoryDirectories();
  ensureDirectoryExistsWithoutFollowingLink(MEMORY_FILES_DIR);
  assertMemoryFilesDirectory();
  restrictDirectoryPermissions(MEMORY_FILES_DIR);
  migrateLegacyMemoryFiles();
  const created = [];
  for (const item of DEFAULT_MEMORY_FILES) {
    const filePath = resolveMemoryFile(item.fileName);
    const existed = existsSync(filePath);
    const db = openMemoryDatabase(filePath);
    db.close();
    if (!existed) created.push(item.fileName);
  }
  const settings = readSettings();
  if (!existsSync(resolveMemoryFile(settings.activeMemoryFile))) {
    writeSettings({ activeMemoryFile: DEFAULT_MEMORY_FILES[0].fileName });
  }
  return {
    memoryHome: MEMORY_HOME,
    memoryFilesDir: MEMORY_FILES_DIR,
    created,
    activeMemoryFile: readSettings().activeMemoryFile,
    searchMode: fts5Available ? 'full-text index' : 'compatibility search',
  };
}

export function getActiveMemory() {
  const settings = readSettings();
  const filePath = resolveMemoryFile(settings.activeMemoryFile);
  if (!existsSync(filePath)) throw new Error(`The active memory file does not exist: ${filePath}`);
  return { fileName: settings.activeMemoryFile, filePath };
}

export function listMemoryFiles() {
  const activeMemoryFile = readSettings().activeMemoryFile;
  return readdirSync(MEMORY_FILES_DIR, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith('.sqlite'))
    .map((entry) => {
      const fullPath = path.join(MEMORY_FILES_DIR, entry.name);
      const fileStat = statSync(fullPath);
      const db = openMemoryDatabase(fullPath);
      let memoryCount;
      try { memoryCount = Number(db.prepare('SELECT COUNT(*) AS n FROM memories').get().n); }
      finally { db.close(); }
      return {
        fileName: entry.name, label: entry.name.replace(/\.sqlite$/i, ''), fullPath,
        isActive: entry.name === activeMemoryFile, memoryCount,
        sizeBytes: fileStat.size, modifiedAt: fileStat.mtime.toISOString(),
      };
    })
    .sort((a, b) => a.label.localeCompare(b.label));
}

export function createMemoryFile(label) {
  const fileName = sanitizeFileLabel(label);
  const targetPath = resolveMemoryFile(fileName);
  if (existsSync(targetPath)) throw new Error(`A memory file named "${fileName}" already exists.`);
  const db = openMemoryDatabase(targetPath);
  db.close();
  return { fileName, fullPath: targetPath };
}

export function setActiveMemoryFile(fileName) {
  const safeName = validateMemoryFileName(fileName);
  const targetPath = resolveMemoryFile(safeName);
  if (!existsSync(targetPath)) throw new Error('That memory file does not exist. Refresh and try again.');
  return writeSettings({ activeMemoryFile: safeName });
}

export function listMemories(fileName) {
  const db = openMemoryDatabase(resolveMemoryFile(fileName));
  try {
    return db.prepare(`SELECT id, category, scope, title, content, created_at, updated_at, source
      FROM memories ORDER BY updated_at DESC, title COLLATE NOCASE`).all();
  } finally { db.close(); }
}

export function saveMemory(input) {
  const category = VALID_CATEGORIES.has(input.category) ? input.category : 'general';
  const scope = String(input.scope ?? '').trim().slice(0, 120);
  const title = cleanText(input.title, 'Memory title', 120);
  const content = cleanText(input.content, 'Memory content', 6000);
  const source = input.source === 'automatic' ? 'automatic' : 'manual';
  const db = openMemoryDatabase(resolveMemoryFile(input.fileName));
  try {
    const timestamp = now();
    if (input.id !== null && input.id !== undefined && input.id !== '') {
      const id = Number(input.id);
      const result = db.prepare('UPDATE memories SET category=?, scope=?, title=?, content=?, updated_at=?, source=? WHERE id=?')
        .run(category, scope, title, content, timestamp, source, id);
      if (Number(result.changes) !== 1) throw new Error('The selected memory no longer exists. Refresh and try again.');
      return { saved: 'updated', id, source };
    }
    const existing = db.prepare('SELECT id FROM memories WHERE category=? AND scope=? AND title=? COLLATE NOCASE').get(category, scope, title);
    if (existing) {
      db.prepare(`UPDATE memories SET content=?, updated_at=?,
        source=CASE WHEN ?='manual' THEN 'manual' ELSE source END WHERE id=?`)
        .run(content, timestamp, source, existing.id);
      return { saved: 'updated', id: Number(existing.id), source };
    }
    const result = db.prepare(`INSERT INTO memories (category, scope, title, content, created_at, updated_at, source)
      VALUES (?, ?, ?, ?, ?, ?, ?)`).run(category, scope, title, content, timestamp, timestamp, source);
    return { saved: 'created', id: Number(result.lastInsertRowid), source };
  } finally { db.close(); }
}

export function deleteMemory(fileName, id) {
  const db = openMemoryDatabase(resolveMemoryFile(fileName));
  try {
    const result = db.prepare('DELETE FROM memories WHERE id=?').run(Number(id));
    if (Number(result.changes) !== 1) throw new Error('Memory not found; nothing was deleted.');
    return { deleted: true };
  } finally { db.close(); }
}

export function copyMemories(sourceFileName, targetFileName, ids) {
  if (!Array.isArray(ids) || ids.length < 1 || ids.length > 100) throw new Error('Select between 1 and 100 memories to copy.');
  if (sourceFileName === targetFileName) throw new Error('Choose a different destination memory file.');
  const sourceDb = openMemoryDatabase(resolveMemoryFile(sourceFileName));
  let selected;
  try {
    const placeholders = ids.map(() => '?').join(',');
    selected = sourceDb.prepare(`SELECT category, scope, title, content, created_at, updated_at, source FROM memories WHERE id IN (${placeholders})`).all(...ids.map(Number));
  } finally { sourceDb.close(); }
  if (selected.length === 0) throw new Error('None of the selected memories were found.');
  const targetDb = openMemoryDatabase(resolveMemoryFile(targetFileName));
  let copied = 0;
  let skipped = 0;
  try {
    const insert = targetDb.prepare(`INSERT INTO memories (category, scope, title, content, created_at, updated_at, source)
      VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(category, scope, title) DO NOTHING`);
    targetDb.exec('BEGIN IMMEDIATE;');
    try {
      for (const memory of selected) {
        const result = insert.run(memory.category, memory.scope, memory.title, memory.content, memory.created_at, now(), memory.source || 'manual');
        if (Number(result.changes) === 1) copied += 1; else skipped += 1;
      }
      targetDb.exec('COMMIT;');
    } catch (error) { targetDb.exec('ROLLBACK;'); throw error; }
  } finally { targetDb.close(); }
  return { copied, skipped, total: selected.length };
}

function tokenizeMemoryQuery(query) {
  return [...new Set(
    String(query ?? '').normalize('NFKC').toLocaleLowerCase()
      .split(/[^\p{L}\p{N}]+/u)
      .filter(Boolean)
  )].slice(0, 32);
}

function makeFtsQuery(terms, operator = 'OR') {
  if (!terms.length) return '';
  return terms.map((term) => `"${term.replaceAll('"', '""')}"*`).join(` ${operator} `);
}

function queryFtsMemories(db, terms, category, limit, operator) {
  const match = makeFtsQuery(terms, operator);
  const categorySql = category ? ' AND m.category = ?' : '';
  const params = category ? [match, category, limit] : [match, limit];
  return db.prepare(`SELECT m.id, m.category, m.scope, m.title, m.content, m.updated_at, m.source
    FROM memory_fts JOIN memories AS m ON m.id = memory_fts.rowid
    WHERE memory_fts MATCH ?${categorySql}
    ORDER BY bm25(memory_fts, 0.5, 5.0, 8.0, 1.0), m.updated_at DESC
    LIMIT ?`).all(...params);
}

function fallbackSearch(db, terms, category, limit, query) {
  let rows = db.prepare('SELECT id, category, scope, title, content, updated_at, source FROM memories').all();
  if (category) rows = rows.filter((row) => row.category === category);
  if (terms.length) {
    const phrase = String(query ?? '').normalize('NFKC').toLocaleLowerCase().trim();
    rows = rows.map((row) => {
      const title = row.title.normalize('NFKC').toLocaleLowerCase();
      const scope = row.scope.normalize('NFKC').toLocaleLowerCase();
      const content = row.content.normalize('NFKC').toLocaleLowerCase();
      const combined = `${title} ${scope} ${content}`;
      let score = 0;
      for (const term of terms) {
        if (title.includes(term)) score += 12;
        if (scope.includes(term)) score += 6;
        if (content.includes(term)) score += 1;
      }
      if (phrase && title.includes(phrase)) score += 24;
      else if (phrase && scope.includes(phrase)) score += 12;
      else if (phrase && content.includes(phrase)) score += 4;
      if (terms.every((term) => combined.includes(term))) score += 10;
      return { row, score };
    }).filter((item) => item.score > 0)
      .sort((a, b) => b.score - a.score || b.row.updated_at.localeCompare(a.row.updated_at))
      .map((item) => item.row);
  } else {
    const order = { general: 0, project: 1, progress: 2 };
    rows.sort((a, b) => order[a.category] - order[b.category] || b.updated_at.localeCompare(a.updated_at));
  }
  return rows.slice(0, limit);
}

export function listMemoriesForModel(query, category, limit = 8) {
  const active = getActiveMemory();
  const db = openMemoryDatabase(active.filePath);
  try {
    const terms = tokenizeMemoryQuery(query);
    let memories;
    if (terms.length && fts5Available) {
      const completeMatches = queryFtsMemories(db, terms, category, limit, 'AND');
      if (completeMatches.length >= limit) {
        memories = completeMatches;
      } else {
        const partialMatches = queryFtsMemories(db, terms, category, limit, 'OR');
        const seen = new Set(completeMatches.map((memory) => memory.id));
        memories = [...completeMatches, ...partialMatches.filter((memory) => !seen.has(memory.id))].slice(0, limit);
      }
    } else if (terms.length) {
      memories = fallbackSearch(db, terms, category, limit, query);
    } else {
      const categorySql = category ? 'WHERE category = ?' : '';
      const order = `ORDER BY CASE WHEN scope = 'user-profile' THEN 0 ELSE 1 END,
        CASE WHEN scope = 'user-profile' THEN
          CASE title COLLATE NOCASE
            WHEN 'Communication preferences' THEN 0
            WHEN 'Stable context' THEN 1
            WHEN 'Long-term goals and interests' THEN 2
            ELSE 3
          END ELSE 0 END,
        CASE category WHEN 'general' THEN 0 WHEN 'project' THEN 1 ELSE 2 END,
        updated_at DESC, title COLLATE NOCASE`;
      memories = category
        ? db.prepare(`SELECT id, category, scope, title, content, updated_at, source FROM memories ${categorySql} ${order} LIMIT ?`).all(category, limit)
        : db.prepare(`SELECT id, category, scope, title, content, updated_at, source FROM memories ${order} LIMIT ?`).all(limit);
    }
    return { active, memories };
  } finally { db.close(); }
}

export function saveMemoryForModel(input) {
  const active = getActiveMemory();
  const result = saveMemory({ ...input, fileName: active.fileName });
  return { ...result, fileName: active.fileName };
}

export function initializeAndGetState() {
  const initialization = initializeMemoryHome();
  return { ...initialization, files: listMemoryFiles(), settingsPath: SETTINGS_PATH };
}
