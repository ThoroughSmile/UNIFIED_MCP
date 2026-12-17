import { createReadStream, watch } from 'node:fs';
import {
  lstat, mkdir, readFile, readdir, realpath, rename, rm, stat, writeFile,
} from 'node:fs/promises';
import { createInterface } from 'node:readline';
import * as z from 'zod/v4';
import path from 'node:path';
import { DEFAULT_MAX_READ_LINES, DEFAULT_MAX_READ_CHARS, normalizeWorkspaceSettings, readFileRange, isWithin, hasPathSeparator, invalidateLineIndex, createRepeatGuard } from './workspace-core.mjs';

const MAX_DIRECTORY_ENTRIES = 100;
const MAX_SEARCH_RESULTS = 30;
const MAX_SEARCH_CHARS = 8_000;
const MAX_SEARCH_FILES = 1_200;
const MAX_SEARCH_FILE_BYTES = 1_000_000;
const MAX_SEARCH_CONTENT_BYTES = 64 * 1024 * 1024;
const MAX_SEARCH_DURATION_MS = 5_000;
const MAX_EXPLICIT_SEARCH_FILE_BYTES = 32 * 1024 * 1024;
const DEFAULT_READ_MATCHES = 6;
const MAX_FOCUSED_READ_CHARS = 8_000;
const SEARCH_SKIP_DIRECTORIES = new Set([
  '.git', 'node_modules', '.venv', 'venv', '__pycache__', '.pytest_cache',
  '.mypy_cache', '.ruff_cache', '.tox', '.turbo', '.parcel-cache', '.angular',
  '.nuxt', '.svelte-kit', '.vite', '.pnpm-store', 'coverage', 'target',
  'bower_components', 'vendor', 'Pods', 'DerivedData', 'dist', 'build', '.next', '.cache',
]);
const SEARCH_SKIP_EXTENSIONS = new Set([
  '.sqlite', '.sqlite3', '.db', '.pyc', '.pyo', '.exe', '.dll', '.png',
  '.jpg', '.jpeg', '.gif', '.webp', '.pdf', '.zip', '.7z', '.mp3', '.mp4',
  '.wav', '.ico', '.parquet', '.bin', '.doc', '.docx', '.xls', '.xlsx',
  '.ppt', '.pptx', '.odt', '.ods', '.odp', '.tar', '.gz', '.bz2', '.xz',
  '.rar', '.class', '.o', '.so', '.dylib', '.wasm', '.iso', '.dmg',
]);

function textResult(text) {
  return { content: [{ type: 'text', text }] };
}

function errorResult(error) {
  return { isError: true, content: [{ type: 'text', text: error.message || String(error) }] };
}


function resolveInputPath(input, currentSettings, defaultWorkspaceRoot) {
  const value = String(input ?? '.').trim() || '.';
  if (currentSettings.accessMode === 'restricted') {
    return path.isAbsolute(value) ? path.resolve(value) : path.resolve(currentSettings.allowedRoot, value);
  }
  const workspaceRoot = currentSettings.workspaceRoot || defaultWorkspaceRoot;
  return path.isAbsolute(value) ? path.resolve(value) : path.resolve(workspaceRoot, value);
}

function assertAllowed(target, currentSettings) {
  if (currentSettings.accessMode === 'restricted' && !isWithin(currentSettings.allowedRoot, target)) {
    throw new Error(`Access denied: '${target}' is outside the selected restricted folder.`);
  }
}

async function resolveExistingPath(input, currentSettings, defaultWorkspaceRoot) {
  const candidate = resolveInputPath(input, currentSettings, defaultWorkspaceRoot);
  const actual = await realpath(candidate);
  assertAllowed(actual, currentSettings);
  return actual;
}

async function resolveNewPath(input, currentSettings, defaultWorkspaceRoot) {
  const candidate = resolveInputPath(input, currentSettings, defaultWorkspaceRoot);
  const parent = await realpath(path.dirname(candidate));
  assertAllowed(parent, currentSettings);
  const destination = path.join(parent, path.basename(candidate));
  try {
    const actualDestination = await realpath(destination);
    assertAllowed(actualDestination, currentSettings);
    return actualDestination;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  return destination;
}

async function assertSettingsDirectory(settingsPath) {
  const directory = path.dirname(settingsPath);
  try {
    let info;
    try {
      info = await lstat(directory);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      await mkdir(directory, { recursive: true });
      info = await lstat(directory);
    }
    if (info.isSymbolicLink() || !info.isDirectory()) {
      throw new Error('Workspace settings directory must be a real directory, not a symbolic link.');
    }
  } catch (error) {
    throw error;
  }
}

async function assertRegularSettingsFile(settingsPath) {
  await assertSettingsDirectory(settingsPath);
  try {
    const info = await lstat(settingsPath);
    if (info.isSymbolicLink() || !info.isFile()) {
      throw new Error('Workspace settings path must be a regular file, not a symbolic link.');
    }
    if (info.size > 64 * 1024) {
      throw new Error('Workspace settings file exceeds the 64 KB size limit.');
    }
    return info;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return null;
  }
}

async function readSettingsFile(settingsPath, fallbackRoot) {
  await assertRegularSettingsFile(settingsPath);
  const raw = JSON.parse(await readFile(settingsPath, 'utf8'));
  const next = normalizeWorkspaceSettings(raw, fallbackRoot);
  if (next.accessMode === 'restricted') {
    const resolvedRoot = await realpath(path.resolve(next.allowedRoot));
    const rootInfo = await stat(resolvedRoot);
    if (!rootInfo.isDirectory()) throw new Error('The restricted access location is not a folder.');
    next.allowedRoot = resolvedRoot;
  }
  return next;
}

async function ensureSettingsFile(settingsPath, fallbackRoot) {
  await assertRegularSettingsFile(settingsPath);
  try {
    await stat(settingsPath);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    const initial = normalizeWorkspaceSettings({
      schemaVersion: 2,
      accessMode: 'restricted',
      allowedRoot: fallbackRoot,
      permissionMode: 'safe',
      maxReadLines: DEFAULT_MAX_READ_LINES,
      maxReadChars: DEFAULT_MAX_READ_CHARS,
    });
    await writeFile(settingsPath, `${JSON.stringify(initial, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' });
  }
}

function shouldStopSearch(state, { checkFileLimit = false } = {}) {
  if (state.byteLimitReached || state.timeLimitReached) return true;
  if (state.results.length >= state.resultLimit) {
    state.resultLimitReached = true;
    return true;
  }
  if (checkFileLimit && state.filesVisited >= state.maxFiles) {
    state.fileLimitReached = true;
    return true;
  }
  if (Date.now() >= state.deadline) {
    state.timeLimitReached = true;
    return true;
  }
  if (state.contentBytesBudgeted >= state.maxContentBytes) {
    state.byteLimitReached = true;
    return true;
  }
  return false;
}

async function walkFiles(startDirectory, state, onFile) {
  if (shouldStopSearch(state, { checkFileLimit: true })) return;
  let entries;
  try {
    entries = await readdir(startDirectory, { withFileTypes: true });
  } catch {
    state.directoriesSkipped += 1;
    return;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (shouldStopSearch(state, { checkFileLimit: true })) break;
    if (entry.isSymbolicLink()) continue;
    const fullPath = path.join(startDirectory, entry.name);
    if (entry.isDirectory()) {
      if (SEARCH_SKIP_DIRECTORIES.has(entry.name.toLowerCase())) continue;
      try {
        const child = await realpath(fullPath);
        if (isWithin(state.searchRoot, child)) await walkFiles(child, state, onFile);
      } catch {
        state.directoriesSkipped += 1;
      }
    } else if (entry.isFile()) {
      state.filesVisited += 1;
      await onFile(fullPath, entry.name);
    }
  }
}

function tokenizeSearchQuery(query) {
  return [...new Set(String(query ?? '').normalize('NFKC').toLocaleLowerCase()
    .split(/[^\p{L}\p{N}]+/u).filter(Boolean))];
}

async function findTextMatches(filePath, needle, terms, maxMatches = 3, searchState = null) {
  const input = createReadStream(filePath, { encoding: 'utf8' });
  const lines = createInterface({ input, crlfDelay: Infinity });
  const matches = [];
  let lineNumber = 0;
  try {
    for await (const line of lines) {
      if (searchState && Date.now() >= searchState.deadline) {
        searchState.timeLimitReached = true;
        lines.close();
        input.destroy();
        break;
      }
      lineNumber += 1;
      const lowerLine = line.normalize('NFKC').toLocaleLowerCase();
      const phraseIndex = lowerLine.indexOf(needle);
      const termIndexes = terms.map((term) => lowerLine.indexOf(term));
      const allTermsMatch = terms.length > 1 && termIndexes.every((index) => index !== -1);
      if (phraseIndex !== -1 || allTermsMatch) {
        const matchIndex = phraseIndex !== -1 ? phraseIndex : Math.min(...termIndexes);
        const start = Math.max(0, matchIndex - 100);
        const end = Math.min(line.length, start + 240);
        const snippet = `${start > 0 ? '…' : ''}${line.slice(start, end).trim()}${end < line.length ? '…' : ''}`;
        matches.push({ lineNumber, snippet });
        if (matches.length >= maxMatches) {
          lines.close();
          input.destroy();
          break;
        }
      }
    }
  } finally {
    lines.close();
    input.destroy();
  }
  return matches;
}

export async function registerWorkspaceTools(server, options = {}) {
  const defaultWorkspaceRoot = path.resolve(options.defaultWorkspaceRoot || process.env.WORKSPACE_ROOT || process.cwd());
  const dataDir = options.dataDir || process.env.UNIFIED_MCP_DATA_DIR || path.resolve('data');
  const settingsPath = path.resolve(process.env.WORKSPACE_SETTINGS_PATH || path.join(dataDir, 'workspace-settings.json'));
  const fallbackRoot = process.env.WORKSPACE_ROOT || defaultWorkspaceRoot;
  await ensureSettingsFile(settingsPath, fallbackRoot);
  let settings = await readSettingsFile(settingsPath, fallbackRoot);
  let settingsError = null;
  // registerTool() creates tools enabled by default in the MCP SDK.
  // Start from that real state so Safe Mode explicitly disables edit on startup.
  let editEnabled = true;
  let editTool;
  const repeatedReads = createRepeatGuard();
  const repeatedSearches = createRepeatGuard();

  function applyPermissionMode(next) {
    const shouldEnable = next.permissionMode === 'operator';
    if (!editTool || shouldEnable === editEnabled) return;
    if (shouldEnable) editTool.enable();
    else editTool.disable();
    editEnabled = shouldEnable;
  }

  async function refreshSettings() {
    try {
      settings = await readSettingsFile(settingsPath, fallbackRoot);
      settingsError = null;
      applyPermissionMode(settings);
      return settings;
    } catch (error) {
      settingsError = error.message;
      throw new Error(`Workspace settings are invalid; the last valid settings remain active. ${error.message}`);
    }
  }

  function getSettingsOrThrow() {
    if (!settings) throw new Error('Workspace settings have not loaded.');
    if (settingsError) throw new Error(`Workspace settings need attention: ${settingsError}`);
    return settings;
  }

  server.registerTool('read', {
    description: 'List a directory or read a text file. For a large or unfamiliar file, use query to retrieve only matching sections with surrounding context; this is preferred over reading the whole file to locate one function or setting. Query matching supports exact phrases and multi-word terms on the same line. Otherwise use start_line/end_line after search has identified relevant lines. A plain read returns a compact default of at most 100 lines and 8,000 characters, even when larger workspace limits are configured; request a specific line range when more is needed. Repeated reads use a cached line index. In Restricted mode, relative paths start at the selected folder. In Unrestricted mode, relative paths start at the configured workspace folder; absolute paths can address other locations.',
    inputSchema: z.object({
      path: z.string().default('.'),
      start_line: z.number().int().min(1).optional(),
      end_line: z.number().int().min(1).optional(),
      query: z.string().trim().min(1).max(200).optional(),
      context_lines: z.number().int().min(0).max(10).default(3),
    }),
  }, async ({ path: requestedPath, start_line, end_line, query, context_lines }) => {
    try {
      const currentSettings = await refreshSettings();
      const target = await resolveExistingPath(requestedPath, currentSettings, defaultWorkspaceRoot);
      const info = await stat(target);
      if (query && !info.isFile()) throw new Error('Query-focused reading requires a text file path. Use search to find files within a folder.');
      const displayPath = currentSettings.accessMode === 'restricted'
        ? (path.relative(currentSettings.allowedRoot, target) || '.')
        : target;
      if (info.isDirectory()) {
        const entries = (await readdir(target, { withFileTypes: true }))
          .filter((entry) => !entry.isSymbolicLink())
          .sort((a, b) => a.name.localeCompare(b.name));
        const shown = entries.slice(0, MAX_DIRECTORY_ENTRIES)
          .map((entry) => `${entry.isDirectory() ? '[DIR] ' : '[FILE] '}${entry.name}`);
        const suffix = entries.length > MAX_DIRECTORY_ENTRIES
          ? `\n... ${entries.length - MAX_DIRECTORY_ENTRIES} more entries omitted.` : '';
        return textResult(`${displayPath}\n${shown.join('\n')}${suffix}`);
      }
      if (!info.isFile()) throw new Error('Only folders and regular text files can be read.');
      if (query && (start_line !== undefined || end_line !== undefined)) {
        throw new Error('Use either query-focused reading or an explicit start_line/end_line range, not both.');
      }
      const fileVersion = [info.size, info.mtimeMs, info.ctimeMs].join(':');
      if (query) {
        const normalizedQuery = query.normalize('NFKC').toLocaleLowerCase();
        const repeatedKey = target + '|' + fileVersion + '|query:' + normalizedQuery + '|context:' + context_lines;
        const repeated = repeatedReads(repeatedKey);
        if (repeated > 2) {
          return errorResult(new Error('This exact focused read has already been returned twice without the file changing. Use the previous result or change the query.'));
        }
        const terms = tokenizeSearchQuery(query);
        const matches = await findTextMatches(target, normalizedQuery, terms, DEFAULT_READ_MATCHES);
        if (!matches.length) return textResult(displayPath + '\nNo matching lines found for query: ' + query + '.');

        const groups = [];
        for (const match of matches) {
          const previous = groups.at(-1);
          if (previous && match.lineNumber - context_lines <= previous.lastMatch + context_lines + 1) {
            previous.lastMatch = match.lineNumber;
            previous.matchLines.push(match.lineNumber);
          } else {
            groups.push({ firstMatch: match.lineNumber, lastMatch: match.lineNumber, matchLines: [match.lineNumber] });
          }
        }

        const sections = [];
        let outputChars = displayPath.length + query.length + 80;
        let omittedSections = 0;
        for (const group of groups) {
          const first = Math.max(1, group.firstMatch - context_lines);
          const last = group.lastMatch + context_lines;
          const excerpt = await readFileRange(target, first, last, {
            maxReadLines: last - first + 1,
            maxReadChars: Math.min(currentSettings.maxReadChars, MAX_FOCUSED_READ_CHARS),
          });
          const header = 'Matched line' + (group.matchLines.length === 1 ? '' : 's') + ' ' + group.matchLines.join(', ') + ' (excerpt ' + first + '-' + excerpt.endLine + '):';
          const block = header + '\n' + excerpt.selected.join('\n');
          const extra = block.length + (sections.length ? 2 : 0);
          if (!excerpt.selected.length || outputChars + extra > MAX_FOCUSED_READ_CHARS) {
            omittedSections += 1;
            continue;
          }
          sections.push(block);
          outputChars += extra;
        }
        if (!sections.length) {
          return textResult(displayPath + '\nMatches were found, but their surrounding lines exceed the focused-read output limit. Reduce context_lines or use an explicit line range.');
        }
        let note = '';
        if (omittedSections) {
          note = '\n\n' + omittedSections + ' additional matching section(s) were omitted to keep this focused read under '
            + MAX_FOCUSED_READ_CHARS.toLocaleString() + ' characters. Narrow the query or reduce context_lines.';
        }
        return textResult(displayPath + '\nFocused results for "' + query + '" (' + matches.length
          + ' matching lines):\n\n' + sections.join('\n\n') + note);
      }
      const first = start_line ?? 1;
      // Keep implicit reads compact even when an older settings file contains
      // the former 500-line / 32 KB defaults. Explicit ranges can use user limits.
      const implicitRead = end_line === undefined;
      const readLimits = {
        ...currentSettings,
        maxReadLines: implicitRead ? Math.min(currentSettings.maxReadLines, DEFAULT_MAX_READ_LINES) : currentSettings.maxReadLines,
        maxReadChars: implicitRead ? Math.min(currentSettings.maxReadChars, DEFAULT_MAX_READ_CHARS) : currentSettings.maxReadChars,
      };
      const requestedLast = end_line ?? (first + readLimits.maxReadLines - 1);
      const repeated = repeatedReads(`${target}|${fileVersion}|${first}|${requestedLast}`);
      if (repeated > 2) {
        return errorResult(new Error('Loop protection: this exact file range has already been returned twice without the file changing. Use the previous result or request a different range.'));
      }
      const result = await readFileRange(target, first, requestedLast, readLimits);
      if (!result.selected.length) {
        if (result.lineTooLong) {
          return textResult(`${displayPath}\nLine ${result.blockedLine ?? first} exceeds the current ${readLimits.maxReadChars.toLocaleString()}-character read limit. Increase the character limit or request a later line. No partial line was returned.`);
        }
        return textResult(`${displayPath}\nNo lines returned. The file contains ${result.totalLines} lines; requested start_line ${first} is past its end.`);
      }
      const notices = [];
      if (result.capped) notices.push(`The request was capped at ${readLimits.maxReadLines} lines.`);
      if (result.moreLines) notices.push(`More lines remain. The next line is ${result.nextLine}; the file contains ${result.totalLines} lines.`);
      if (result.lineTooLong) notices.push(`Line ${result.blockedLine ?? result.nextLine} alone exceeds the ${readLimits.maxReadChars.toLocaleString()}-character limit; no partial line was returned.`);
      else if (result.truncated) notices.push(`The response reached the ${readLimits.maxReadChars.toLocaleString()}-character output limit. Only complete lines were returned; continue at the reported next line.`);
      if (implicitRead && result.moreLines) notices.push('This was a compact default read. Use query to retrieve a matching section, or request an explicit line range for more context.');
      if (result.indexFallback) notices.push('This very large file used sequential reading because a full line index would be too large to cache.');
      const header = `${displayPath}\nLines ${first}-${result.endLine} of ${result.totalLines ?? 'at least ' + result.endLine}:`;
      return textResult(`${header}\n${result.selected.join('\n')}${notices.length ? `\n\n${notices.join(' ')}` : ''}`);
    } catch (error) { return errorResult(error); }
  });

  server.registerTool('search', {
    description: 'Search file names and text contents under a directory, or search one explicitly named file. Matching is case-insensitive: an exact phrase matches as before, and multi-word queries also match lines containing every query term in any order. Returns up to three matching lines per file with nearby context. Recursive searches skip generated/dependency folders, common non-text formats, and files over 1 MB, and stop at 1,200 files, 64 MB of scanned text, or 5 seconds. Explicitly selected files are limited to 32 MB. When a search limit is reached, partial results and the reason are returned. In Restricted mode, relative paths start at the selected folder. In Unrestricted mode, relative paths start at the configured workspace folder; absolute paths can address other locations.',
    inputSchema: z.object({
      query: z.string().min(1).max(200),
      path: z.string().default('.'),
      limit: z.number().int().min(1).max(MAX_SEARCH_RESULTS).default(20),
    }),
  }, async ({ query, path: requestedPath, limit }) => {
    try {
      const currentSettings = await refreshSettings();
      const start = await resolveExistingPath(requestedPath, currentSettings, defaultWorkspaceRoot);
      const info = await stat(start);
      if (!info.isDirectory() && !info.isFile()) throw new Error('Search path must be a folder or a regular file.');
      const repeated = repeatedSearches(`${start}|${query.toLocaleLowerCase()}|${limit}`);
      if (repeated > 2) {
        return errorResult(new Error('Loop protection: this exact search was already run twice recently. Use the previous results or change the search terms or folder.'));
      }
      const needle = query.normalize('NFKC').toLocaleLowerCase();
      const terms = tokenizeSearchQuery(query);
      const state = {
        filesVisited: 0, directoriesSkipped: 0, filesSkippedByType: 0,
        oversizedFilesSkipped: 0, unreadableFilesSkipped: 0, explicitFileTooLarge: false,
        resultLimit: limit, results: [], searchRoot: info.isDirectory() ? start : path.dirname(start),
        maxFiles: options.searchLimits?.maxFiles ?? MAX_SEARCH_FILES,
        maxContentBytes: options.searchLimits?.maxContentBytes ?? MAX_SEARCH_CONTENT_BYTES,
        deadline: Date.now() + (options.searchLimits?.maxDurationMs ?? MAX_SEARCH_DURATION_MS),
        contentBytesBudgeted: 0,
        resultLimitReached: false, fileLimitReached: false, byteLimitReached: false, timeLimitReached: false,
      };
      const inspectFile = async (fullPath, name) => {
        if (shouldStopSearch(state)) return;
        const displayPath = currentSettings.accessMode === 'restricted'
          ? (path.relative(currentSettings.allowedRoot, fullPath) || path.basename(fullPath))
          : fullPath;
        const lowerName = name.normalize('NFKC').toLocaleLowerCase();
        if (lowerName.includes(needle) || (terms.length > 1 && terms.every((term) => lowerName.includes(term)))) {
          state.results.push(`${displayPath} [filename match]`);
          return;
        }
        if (SEARCH_SKIP_EXTENSIONS.has(path.extname(name).toLowerCase())) {
          state.filesSkippedByType += 1;
          return;
        }
        try {
          const fileInfo = await stat(fullPath);
          if (fileInfo.size > MAX_SEARCH_FILE_BYTES && info.isDirectory()) {
            state.oversizedFilesSkipped += 1;
            return;
          }
          if (info.isFile() && fileInfo.size > MAX_EXPLICIT_SEARCH_FILE_BYTES) {
            state.explicitFileTooLarge = true;
            return;
          }
          if (state.contentBytesBudgeted + fileInfo.size > state.maxContentBytes) {
            state.byteLimitReached = true;
            return;
          }
          state.contentBytesBudgeted += fileInfo.size;
          const matches = await findTextMatches(fullPath, needle, terms, 3, state);
          for (const match of matches) {
            state.results.push(`${displayPath}:${match.lineNumber}: ${match.snippet}`);
            if (state.results.length >= limit) break;
          }
        } catch {
          state.unreadableFilesSkipped += 1;
        }
      };
      if (info.isDirectory()) {
        await walkFiles(start, state, inspectFile);
      } else {
        state.filesVisited = 1;
        await inspectFile(start, path.basename(start));
      }
      shouldStopSearch(state, { checkFileLimit: true });
      const includedResults = [];
      let outputChars = 0;
      let omittedResults = 0;
      for (const result of state.results) {
        const extra = result.length + (includedResults.length ? 1 : 0);
        if (outputChars + extra > MAX_SEARCH_CHARS) { omittedResults += 1; continue; }
        includedResults.push(result);
        outputChars += extra;
      }
      const output = includedResults.length ? includedResults.join('\n') : (state.results.length ? 'Matches were found, but the first result exceeds the output limit.' : 'No matches found.');
      const notes = [`Searched ${state.filesVisited} files.`];
      if (state.resultLimitReached) notes.push(`Stopped after reaching the requested ${limit}-result limit; additional matches may exist.`);
      if (state.fileLimitReached) notes.push(`Stopped after inspecting ${state.maxFiles.toLocaleString()} files; additional matches may exist.`);
      if (state.byteLimitReached) notes.push(`Stopped because the next eligible file would exceed the ${(state.maxContentBytes / (1024 * 1024)).toLocaleString()} MB per-search file-content budget (${(state.contentBytesBudgeted / (1024 * 1024)).toFixed(1)} MB already counted); additional matches may exist. Narrow the folder or search a specific file.`);
      if (state.timeLimitReached) notes.push(`Stopped after the ${options.searchLimits?.maxDurationMs ?? MAX_SEARCH_DURATION_MS} ms search time budget; results may be partial. Narrow the folder or search a specific file.`);
      if (state.explicitFileTooLarge) notes.push(`The explicitly selected file exceeds the ${MAX_EXPLICIT_SEARCH_FILE_BYTES / (1024 * 1024)} MB search limit. Use focused read with a query or split the file into smaller sections.`);
      if (omittedResults) notes.push(`Omitted ${omittedResults} additional matches to keep the response within the output limit.`);
      if (state.directoriesSkipped) notes.push(`Skipped ${state.directoriesSkipped} unreadable directories.`);
      if (state.filesSkippedByType) notes.push(`Skipped ${state.filesSkippedByType} binary or unsupported file types.`);
      if (state.oversizedFilesSkipped) notes.push(`Skipped ${state.oversizedFilesSkipped} files larger than 1 MB during recursive content searching; matching filenames are still reported. Explicitly selected files are limited to 32 MB.`);
      if (state.unreadableFilesSkipped) notes.push(`Could not read ${state.unreadableFilesSkipped} files.`);
      if (info.isFile()) notes.push('Search was limited to the explicitly selected file.');
      return textResult(`${output}\n\n${notes.join(' ')}`);
    } catch (error) { return errorResult(error); }
  });

  editTool = server.registerTool('edit', {
    description: 'Operator Mode only. Create, overwrite, or precisely replace file contents; create folders; move or rename files; or delete files. This tool is unavailable in Safe Mode. In Restricted mode, all source and destination paths must remain within the selected folder.',
    inputSchema: z.object({
      path: z.string().min(1),
      operation: z.enum(['create', 'overwrite', 'replace', 'create_directory', 'move', 'rename', 'delete']),
      content: z.string().optional(),
      find: z.string().optional(),
      replacement: z.string().optional(),
      destination: z.string().optional(),
    }),
  }, async ({ path: requestedPath, operation, content, find, replacement, destination }) => {
    try {
      const currentSettings = await refreshSettings();
      if (currentSettings.permissionMode !== 'operator') throw new Error('Workspace is in Safe Mode. Switch to Operator Mode before making changes.');
      if (operation === 'delete') {
        const target = await resolveExistingPath(requestedPath, currentSettings, defaultWorkspaceRoot);
        const info = await stat(target);
        if (!info.isFile()) throw new Error('Delete currently supports files only; folders cannot be deleted.');
        await rm(target);
        invalidateLineIndex(target);
        return textResult(`Deleted ${target}.`);
      }
      if (operation === 'move' || operation === 'rename') {
        if (!destination?.trim()) throw new Error('destination is required for move or rename.');
        const source = await resolveExistingPath(requestedPath, currentSettings, defaultWorkspaceRoot);
        const sourceInfo = await stat(source);
        if (!sourceInfo.isFile()) throw new Error('Move and rename currently support files only.');
        let destinationInput = destination.trim();
        if (operation === 'rename' && !path.isAbsolute(destinationInput) && !hasPathSeparator(destinationInput)) {
          destinationInput = path.join(path.dirname(requestedPath), destinationInput);
        }
        const target = await resolveNewPath(destinationInput, currentSettings, defaultWorkspaceRoot);
        try {
          await stat(target);
          throw new Error('The destination already exists; no file was moved or overwritten.');
        } catch (error) { if (error.code !== 'ENOENT') throw error; }
        await rename(source, target);
        invalidateLineIndex(source);
        invalidateLineIndex(target);
        return textResult(`${operation === 'rename' ? 'Renamed' : 'Moved'} file to ${target}.`);
      }
      const target = await resolveNewPath(requestedPath, currentSettings, defaultWorkspaceRoot);
      if (operation === 'create_directory') {
        await mkdir(target);
        return textResult(`Created directory ${target}.`);
      }
      if (operation === 'create') {
        if (content === undefined) throw new Error('content is required for create.');
        await writeFile(target, content, { encoding: 'utf8', flag: 'wx' });
        invalidateLineIndex(target);
        return textResult(`Created ${target}.`);
      }
      if (operation === 'overwrite') {
        if (content === undefined) throw new Error('content is required for overwrite.');
        const existing = await resolveExistingPath(requestedPath, currentSettings, defaultWorkspaceRoot);
        const info = await stat(existing);
        if (!info.isFile()) throw new Error('Overwrite only supports existing files.');
        await writeFile(existing, content, 'utf8');
        invalidateLineIndex(existing);
        return textResult(`Overwrote ${existing}.`);
      }
      if (operation === 'replace') {
        if (!find) throw new Error('find is required for replace.');
        if (replacement === undefined) throw new Error('replacement is required for replace.');
        const existing = await resolveExistingPath(requestedPath, currentSettings, defaultWorkspaceRoot);
        const info = await stat(existing);
        if (!info.isFile()) throw new Error('Replace only supports existing files.');
        const original = await readFile(existing, 'utf8');
        const firstIndex = original.indexOf(find);
        if (firstIndex === -1) throw new Error('The exact text to replace was not found; no changes were made.');
        if (original.indexOf(find, firstIndex + find.length) !== -1) throw new Error('The text occurs more than once; provide a more specific passage. No changes were made.');
        const updated = original.slice(0, firstIndex) + replacement + original.slice(firstIndex + find.length);
        await writeFile(existing, updated, 'utf8');
        invalidateLineIndex(existing);
        return textResult(`Updated one matching passage in ${existing}.`);
      }
      throw new Error('Unsupported edit operation.');
    } catch (error) { return errorResult(error); }
  });

  applyPermissionMode(settings);
  let settingsWatcher;
  try {
    settingsWatcher = watch(path.dirname(settingsPath), (eventType, filename) => {
      if (!filename || filename.toString() === path.basename(settingsPath)) {
        void refreshSettings().catch((error) => console.error(`Workspace settings reload failed: ${error.message}`));
      }
    });
    settingsWatcher.on('error', (error) => console.error(`Workspace settings watcher error: ${error.message}`));
    settingsWatcher.unref?.();
  } catch (error) {
    console.error(`Workspace settings watcher could not start: ${error.message}`);
  }
  return { settingsPath, getSettings: () => settings, refreshSettings, close: () => settingsWatcher?.close() };
}

