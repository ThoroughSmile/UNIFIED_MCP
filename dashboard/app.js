const token = document.querySelector('meta[name="memory-token"]').content;
const $ = (id) => document.getElementById(id);
const state = { files: [], activeFile: null, viewFile: null, memories: [], selectedIds: new Set(), clipboard: [], editingId: null, toastTimer: null };

function api(path, options = {}) {
  const headers = { ...(options.headers || {}) };
  if (options.body !== undefined) { headers['Content-Type'] = 'application/json'; headers['X-Memory-Token'] = token; }
  return fetch(path, { ...options, headers }).then(async (response) => {
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(result.error || `Request failed (${response.status}).`);
    return result;
  });
}
function post(path, body) { return api(path, { method: 'POST', body: JSON.stringify(body) }); }
function escapeHtml(value) { return String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[c])); }
function fileLabel(fileName) { return String(fileName || '').replace(/\.sqlite$/i, ''); }
function showToast(message, error = false) {
  const toast = $('toast'); toast.textContent = message; toast.classList.toggle('error', error); toast.classList.add('visible');
  clearTimeout(state.toastTimer); state.toastTimer = setTimeout(() => toast.classList.remove('visible'), 3600);
}
function prettyDate(value) {
  if (!value) return '';
  const date = new Date(value); if (Number.isNaN(date.valueOf())) return '';
  return date.toLocaleDateString(undefined, { month:'short', day:'numeric' });
}
function currentFile() { return state.files.find((file) => file.fileName === state.viewFile); }

async function loadState(preferredFile = null) {
  const result = await api('/api/state');
  state.files = result.files;
  state.activeFile = result.activeMemoryFile;
  $('memory-home-path').textContent = result.memoryFilesDir;
  if (!state.viewFile || !state.files.some((file) => file.fileName === state.viewFile)) state.viewFile = preferredFile || state.activeFile;
  const viewing = currentFile();
  $('selected-file-title').textContent = viewing ? fileLabel(viewing.fileName) : 'No memory file selected';
  $('selected-file-path').textContent = viewing?.fullPath || '';
  renderProfiles(); renderActiveBanner();
  await loadMemories();
}
async function loadMemories() {
  if (!state.viewFile) return;
  const result = await api(`/api/memories?fileName=${encodeURIComponent(state.viewFile)}`);
  state.memories = result.memories;
  state.selectedIds.clear();
  const viewing = currentFile();
  $('selected-file-title').textContent = viewing ? fileLabel(viewing.fileName) : fileLabel(state.viewFile);
  $('selected-file-path').textContent = viewing?.fullPath || '';
  renderProfiles(); renderActiveBanner(); renderMemoryList(); updateSelectionUI();
  if (!state.editingId || !state.memories.some((m) => m.id === state.editingId)) clearEditor(false);
}
function renderProfiles() {
  const list = $('profile-list');
  list.innerHTML = state.files.map((file) => `
    <button class="profile-item ${file.fileName === state.viewFile ? 'selected' : ''} ${file.fileName === state.activeFile ? 'active' : ''}" data-file="${escapeHtml(file.fileName)}" type="button">
      <span class="profile-icon">▤</span><span class="profile-meta"><span class="profile-name">${escapeHtml(fileLabel(file.fileName))}</span><span class="profile-count">${file.memoryCount} ${file.memoryCount === 1 ? 'memory' : 'memories'}</span></span><span class="active-dot" title="${file.fileName === state.activeFile ? 'Active for model' : 'Not active'}"></span>
    </button>`).join('');
  list.querySelectorAll('[data-file]').forEach((button) => button.addEventListener('click', () => selectFile(button.dataset.file)));
}
function renderActiveBanner() {
  const active = state.files.find((file) => file.fileName === state.activeFile);
  $('active-file-name').textContent = active ? fileLabel(active.fileName) : 'No active memory file';
  const viewingActive = state.viewFile === state.activeFile;
  $('active-status').textContent = viewingActive ? 'Currently selected' : 'Different file selected';
  $('active-status').classList.toggle('not-active', !viewingActive);
  $('use-file-button').disabled = viewingActive || !state.viewFile;
  $('use-file-button').textContent = viewingActive ? 'Active for model' : 'Use this file for model';
}
async function selectFile(fileName) {
  state.viewFile = fileName; state.editingId = null; clearEditor(false);
  $('selected-file-title').textContent = fileLabel(fileName); $('selected-file-path').textContent = 'Loading file location…';
  await loadMemories();
}
function renderMemoryList() {
  const query = $('search-input').value.trim().toLowerCase();
  const category = $('category-filter').value;
  const visible = state.memories.filter((memory) => {
    const text = `${memory.title} ${memory.scope} ${memory.content} ${memory.category}`.toLowerCase();
    return (!query || text.includes(query)) && (category === 'all' || memory.category === category);
  });
  $('memory-count').textContent = `${visible.length} of ${state.memories.length} ${state.memories.length === 1 ? 'entry' : 'entries'}`;
  const list = $('memory-list');
  if (!visible.length) {
    list.innerHTML = `<div class="empty-state"><strong>${state.memories.length ? 'No matching memories' : 'This memory file is empty'}</strong>${state.memories.length ? 'Try a different search or category.' : 'Create a memory or copy one from another file.'}</div>`;
    return;
  }
  list.innerHTML = visible.map((memory) => `
    <div class="memory-row ${memory.id === state.editingId ? 'selected' : ''}" data-id="${memory.id}">
      <input class="memory-check" type="checkbox" aria-label="Select ${escapeHtml(memory.title)}" data-select-id="${memory.id}" ${state.selectedIds.has(memory.id) ? 'checked' : ''}>
      <div class="memory-row-main"><div class="memory-title">${escapeHtml(memory.title)}</div><div class="memory-meta"><span class="category-pill ${memory.category}">${escapeHtml(memory.category)}</span><span class="category-pill ${memory.source === 'automatic' ? 'automatic' : 'manual'}">${memory.source === 'automatic' ? 'Auto-saved' : 'Manual'}</span>${memory.scope ? `<span>${escapeHtml(memory.scope)}</span>` : '<span>General scope</span>'}</div></div>
      <span class="memory-time">${prettyDate(memory.updated_at)}</span>
    </div>`).join('');
  list.querySelectorAll('.memory-row').forEach((row) => row.addEventListener('click', (event) => {
    if (event.target.matches('.memory-check')) return;
    openMemory(Number(row.dataset.id));
  }));
  list.querySelectorAll('[data-select-id]').forEach((checkbox) => checkbox.addEventListener('change', () => {
    const id = Number(checkbox.dataset.selectId); if (checkbox.checked) state.selectedIds.add(id); else state.selectedIds.delete(id); updateSelectionUI();
  }));
}
function updateSelectionUI() {
  $('selected-count').textContent = `${state.selectedIds.size} selected`;
  $('copy-button').disabled = state.selectedIds.size === 0;
  const allVisible = [...$('memory-list').querySelectorAll('[data-select-id]')];
  $('select-all').checked = allVisible.length > 0 && allVisible.every((box) => box.checked);
  $('select-all').indeterminate = allVisible.some((box) => box.checked) && !allVisible.every((box) => box.checked);
  const bar = $('paste-bar'); bar.hidden = state.clipboard.length === 0;
  $('clipboard-title').textContent = `${state.clipboard.length} ${state.clipboard.length === 1 ? 'memory' : 'memories'} copied`;
  $('clipboard-subtitle').textContent = `From ${fileLabel(state.clipboardSource || '')}`;
  $('paste-button').disabled = !state.viewFile || state.viewFile === state.clipboardSource;
  $('paste-button').textContent = state.viewFile === state.clipboardSource ? 'Choose another file' : 'Paste here';
}
function openMemory(id) {
  const memory = state.memories.find((entry) => entry.id === id); if (!memory) return;
  state.editingId = id;
  $('memory-id').value = String(id); $('memory-title').value = memory.title; $('memory-category').value = memory.category;
  $('memory-scope').value = memory.scope || ''; $('memory-content').value = memory.content;
  $('editor-heading').textContent = 'Edit memory'; $('editor-subtitle').textContent = `Memory #${id} · ${memory.source === 'automatic' ? 'Auto-saved by model' : 'Manually saved'} · Updated ${new Date(memory.updated_at).toLocaleString()}`;
  $('edit-state').textContent = 'EDITING'; $('edit-state').classList.add('editing'); $('delete-button').disabled = false;
  $('save-button').textContent = 'Save changes'; updateContentLength(); renderMemoryList();
}
function clearEditor(render = true) {
  state.editingId = null; $('memory-id').value = ''; $('memory-title').value = ''; $('memory-category').value = 'general'; $('memory-scope').value = ''; $('memory-content').value = '';
  $('editor-heading').textContent = 'New memory'; $('editor-subtitle').textContent = 'Create a new entry in the selected file';
  $('edit-state').textContent = 'NEW'; $('edit-state').classList.remove('editing'); $('delete-button').disabled = true; $('save-button').textContent = 'Save memory'; updateContentLength();
  if (render) renderMemoryList();
}
function updateContentLength() { $('content-length').textContent = `${$('memory-content').value.length.toLocaleString()} / 6,000`; }

$('refresh-button').addEventListener('click', async () => { try { await loadState(state.viewFile); showToast('Memory list refreshed.'); } catch (e) { showToast(e.message, true); } });
$('search-input').addEventListener('input', renderMemoryList);
$('category-filter').addEventListener('change', renderMemoryList);
$('memory-content').addEventListener('input', updateContentLength);
$('new-memory-button').addEventListener('click', () => { if (!state.viewFile) return; clearEditor(); $('memory-title').focus(); });
$('clear-editor-button').addEventListener('click', () => clearEditor());
$('use-file-button').addEventListener('click', async () => {
  try { await post('/api/active', { fileName: state.viewFile }); await loadState(state.viewFile); showToast(`${fileLabel(state.activeFile)} is now active for the model.`); }
  catch (e) { showToast(e.message, true); }
});
$('memory-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  try {
    const result = await post('/api/memories', { fileName: state.viewFile, id: state.editingId, title: $('memory-title').value, category: $('memory-category').value, scope: $('memory-scope').value, content: $('memory-content').value });
    await loadState(state.viewFile); openMemory(result.id); showToast(result.saved === 'created' ? 'Memory created.' : 'Memory updated.');
  } catch (e) { showToast(e.message, true); }
});
$('delete-button').addEventListener('click', async () => {
  if (!state.editingId) return;
  const title = $('memory-title').value;
  if (!window.confirm(`Delete "${title}" from ${fileLabel(state.viewFile)}? This cannot be undone.`)) return;
  try { await post('/api/memories/delete', { fileName: state.viewFile, id: state.editingId }); clearEditor(false); await loadState(state.viewFile); showToast('Memory deleted.'); }
  catch (e) { showToast(e.message, true); }
});
$('select-all').addEventListener('change', () => {
  $('memory-list').querySelectorAll('[data-select-id]').forEach((checkbox) => { checkbox.checked = $('select-all').checked; const id = Number(checkbox.dataset.selectId); if (checkbox.checked) state.selectedIds.add(id); else state.selectedIds.delete(id); });
  updateSelectionUI();
});
$('copy-button').addEventListener('click', () => {
  state.clipboard = state.memories.filter((memory) => state.selectedIds.has(memory.id)).map((memory) => ({ ...memory }));
  state.clipboardSource = state.viewFile; updateSelectionUI(); showToast(`${state.clipboard.length} memories copied. Select another file and paste.`);
});
$('paste-button').addEventListener('click', async () => {
  if (!state.clipboard.length || !state.viewFile || state.viewFile === state.clipboardSource) return;
  try {
    const result = await post('/api/copy', { sourceFileName: state.clipboardSource, targetFileName: state.viewFile, ids: state.clipboard.map((memory) => memory.id) });
    await loadState(state.viewFile); showToast(`Copied ${result.copied}; skipped ${result.skipped} existing ${result.skipped === 1 ? 'entry' : 'entries'}.`);
  } catch (e) { showToast(e.message, true); }
});
$('new-file-button').addEventListener('click', () => { $('new-file-name').value = ''; $('new-file-dialog').showModal(); $('new-file-name').focus(); });
$('new-file-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  try {
    const result = await post('/api/files', { label: $('new-file-name').value });
    $('new-file-dialog').close(); state.viewFile = result.fileName; clearEditor(false); await loadState(result.fileName); clearEditor(false); showToast(`Created ${fileLabel(result.fileName)}. It is not active for the model until you select Use this file for model.`);
  } catch (e) { showToast(e.message, true); }
});
$('cancel-new-file').addEventListener('click', () => $('new-file-dialog').close());

(async () => {
  try { await loadState(); $('selected-file-title').textContent = fileLabel(state.viewFile); $('selected-file-path').textContent = currentFile()?.fullPath || ''; updateSelectionUI(); }
  catch (error) { $('memory-list').innerHTML = `<div class="empty-state"><strong>Could not load memory files</strong>${escapeHtml(error.message)}</div>`; showToast(error.message, true); }
})();
