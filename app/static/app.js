/* Meeting Companion - page logic. Plain JavaScript, no libraries.

   Sections:
     1. Helpers
     2. Transcript format     reading .txt transcripts, Markdown export
     3. Status                server + Audio Bridge lights in the sidebar
     4. Library               sidebar list, folders, drag and drop, search
     5. Viewer                reading, editing, renaming, sharing a transcript
     6. Player                audio player synced with the text
     7. Recorder              live recording, bookmarks, notes, audio devices
     8. Import                transcribe an audio or video file
     9. Trash and Storage
    10. Start-up
*/

// =====================================================================
// 1. Helpers
// =====================================================================

const $ = id => document.getElementById(id);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const LABEL = { 'small': 'Fast', 'medium': 'Balanced', 'large-v3-turbo': 'Most accurate' };
const DESC = { 'small': 'Fast: quickest, misses more words', 'medium': 'Balanced (recommended)', 'large-v3-turbo': 'Most accurate: slowest' };
const LANGS = [['en', 'English'], ['auto', 'Hindi + English (auto)'], ['hi', 'Hindi'], ['translate', 'Translate everything to English']];
const BRIDGE = 'ws://127.0.0.1:8765/';

const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const size = b => b >= 1e9 ? (b / 1e9).toFixed(1) + ' GB' : b >= 1e6 ? Math.round(b / 1e6) + ' MB' : Math.round(b / 1e3) + ' KB';
const pad = n => String(n).padStart(2, '0');
const plural = (n, word) => `${n.toLocaleString()} ${word}${n === 1 ? '' : 's'}`;
function duration(sec) { sec = Math.max(0, Math.floor(sec)); const h = Math.floor(sec / 3600); return (h ? h + ':' + pad(Math.floor(sec / 60) % 60) : Math.floor(sec / 60)) + ':' + pad(sec % 60); }
function pref(k, v) { try { if (v === undefined) return localStorage.getItem('mc-' + k); localStorage.setItem('mc-' + k, v); } catch (e) {} }

async function api(path, opts = {}) {
  if (opts.json !== undefined) { opts.body = JSON.stringify(opts.json); opts.headers = { 'Content-Type': 'application/json' }; }
  const r = await fetch(path, opts);
  if (!r.ok) { let d = r.statusText; try { d = (await r.json()).detail || d; } catch (e) {} throw new Error(d); }
  return r;
}
const getJSON = async path => (await api(path)).json();

let toastTimer;
function toast(msg) { const t = $('toast'); t.textContent = msg; t.hidden = false; clearTimeout(toastTimer); toastTimer = setTimeout(() => t.hidden = true, 3000); }
function notice(msg, kind = 'warn') { const n = $('notice'); n.hidden = !msg; n.textContent = msg || ''; n.className = 'notice ' + kind; }
async function copyText(text, msg = 'Copied to clipboard') {
  try { await navigator.clipboard.writeText(text); toast(msg); return true; } catch (e) { toast('Could not copy'); return false; }
}
function downloadBlob(text, filename, type = 'text/plain') {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type: type + ';charset=utf-8' }));
  a.download = filename; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

// One reusable dialog. Resolves true / the typed text, or null when cancelled.
function dlg({ title, text = '', ok = 'OK', cancel = 'Cancel', danger = false, input = null }) {
  const d = $('dlg'), inp = $('dlgInput');
  if (d.open) return Promise.resolve(null);
  $('dlgTitle').textContent = title; $('dlgText').textContent = text; $('dlgText').hidden = !text;
  inp.hidden = input === null; inp.value = input ?? '';
  $('dlgOk').textContent = ok; $('dlgOk').className = 'btn ' + (danger ? 'danger' : 'primary');
  $('dlgCancel').textContent = cancel;
  d.returnValue = ''; d.showModal();
  if (input !== null) { inp.focus(); inp.select(); }
  return new Promise(res => d.addEventListener('close', () =>
    res(d.returnValue === 'ok' ? (input === null ? true : inp.value) : null), { once: true }));
}

// A short two-note sound when something stops unexpectedly.
function cue() {
  try {
    const c = new AudioContext(), o = c.createOscillator(), g = c.createGain();
    o.connect(g).connect(c.destination);
    o.frequency.setValueAtTime(880, c.currentTime); o.frequency.setValueAtTime(587, c.currentTime + 0.2);
    g.gain.setValueAtTime(0.0001, c.currentTime);
    g.gain.exponentialRampToValueAtTime(0.25, c.currentTime + 0.03);
    g.gain.exponentialRampToValueAtTime(0.0001, c.currentTime + 0.55);
    o.start(); o.stop(c.currentTime + 0.6); setTimeout(() => c.close(), 1000);
  } catch (e) {}
}

// Switch between the main views (recorder, viewer, import, trash, storage).
function showView(id) {
  for (const v of document.querySelectorAll('main > .view')) v.hidden = v.id !== id;
  for (const b of document.querySelectorAll('.nav[data-view]')) b.classList.toggle('sel', b.dataset.view === id);
  if (id !== 'viewer') { viewing = null; renderFiles(); }
  if (id === 'trash') loadTrash();
  if (id === 'storage') loadStorage();
}
document.querySelectorAll('.nav[data-view]').forEach(b => b.onclick = () => showView(b.dataset.view));

// =====================================================================
// 2. Transcript format
// A transcript file: a few header lines, then one line per sentence:
//   [10:32:05] What was said.
//   [10:32:09] >> NOTE: something typed during the meeting
//   [10:32:11] >> BOOKMARK
// =====================================================================

const LINE_RE = /^\[(\d\d):(\d\d):(\d\d)\] (.*)$/;
const toSec = (h, m, s) => +h * 3600 + +m * 60 + +s;

function parseTranscript(text, fileName = '') {
  const head = [], lines = [];
  for (const raw of text.split(/\r?\n/)) {
    const m = raw.match(LINE_RE);
    if (!m) { if (raw.trim() && !lines.length) head.push(raw.trim()); continue; }
    lines.push(makeLine(`${m[1]}:${m[2]}:${m[3]}`, m[4]));
  }
  // The audio starts at the time in the "Audio starts:" header (older files: the time in the file name).
  const startHead = head.find(h => h.startsWith('Audio starts:'));
  const fromName = fileName.match(/_(\d\d)-(\d\d)-(\d\d)/);
  const start = startHead ? startHead.slice(14) : fromName ? `${fromName[1]}:${fromName[2]}:${fromName[3]}` : (lines[0] || {}).time || '00:00:00';
  setOffsets(lines, start);
  return { head, lines, start };
}

function makeLine(time, body) {
  if (body.startsWith('>> NOTE: ')) return { time, kind: 'note', text: body.slice(9) };
  if (body.startsWith('>> BOOKMARK')) return { time, kind: 'bookmark', text: body.slice(11).replace(/^:\s*/, '') };
  return { time, kind: 'text', text: body };
}

function setOffsets(lines, start) {
  const base = toSec(...start.split(':'));
  for (const l of lines) l.sec = (toSec(...l.time.split(':')) - base + 86400) % 86400;
}

// Consecutive sentences become one paragraph (a new one after a pause or every 4 sentences).
function groupLines(lines) {
  const out = []; let cur = null;
  for (const l of lines) {
    if (l.kind !== 'text') { out.push({ kind: l.kind, lines: [l] }); cur = null; continue; }
    const prev = cur && cur.lines[cur.lines.length - 1];
    if (cur && cur.lines.length < 4 && l.sec - prev.sec < 12) cur.lines.push(l);
    else { cur = { kind: 'text', lines: [l] }; out.push(cur); }
  }
  return out;
}

const MARKER_RE = /(\[unclear - check audio\]|\[noise - check audio\]|\S+\(\?\)\S*)/;

// Text with markers turned into "check audio" chips and dotted-underlined unsure words.
function textNodes(text) {
  const frag = document.createDocumentFragment();
  for (const part of text.split(MARKER_RE)) {
    if (!part) continue;
    if (part.startsWith('[unclear') || part.startsWith('[noise')) {
      const b = document.createElement('button'); b.className = 'chip';
      b.textContent = part.startsWith('[unclear') ? 'unclear · check audio' : 'noise · check audio';
      b.title = 'The model wasn’t sure here. Click to listen, then fix it with Edit.';
      frag.append(b);
    } else if (part.includes('(?)')) {
      const s = document.createElement('span'); s.className = 'unsure';
      s.textContent = part.replace('(?)', ''); s.title = 'Not sure about this word. Click to listen.';
      frag.append(s);
    } else frag.append(part);
  }
  return frag;
}

function paraEl(group) {
  const first = group.lines[0];
  const p = document.createElement('div'); p.className = 'para ' + group.kind;
  const t = document.createElement('time'); t.textContent = first.time; t.dataset.sec = first.sec;
  const body = document.createElement('div'); body.className = 'ptext';
  if (group.kind === 'note') body.textContent = 'Note: ' + first.text;
  else if (group.kind === 'bookmark') body.textContent = '★ Bookmark' + (first.text ? ' · ' + first.text : '');
  else for (const l of group.lines) {
    const s = document.createElement('span'); s.className = 's'; s.dataset.sec = l.sec;
    s.append(textNodes(l.text), ' ');
    body.append(s);
  }
  p.append(t, body); return p;
}

function renderTranscript(box, lines) {
  box.innerHTML = '';
  for (const g of groupLines(lines)) box.append(paraEl(g));
}

function stats(lines, seconds) {
  const text = lines.filter(l => l.kind === 'text')
    .map(l => l.text.replace(/\[(unclear|noise) - check audio\]/g, ' ').replace(/\(\?\)/g, '')).join(' ');
  const words = (text.match(/\S+/g) || []).length;
  return `${plural(words, 'word')} · ${duration(seconds)} · ${plural(lines.filter(l => l.kind === 'text').length, 'line')}`;
}

function toMarkdown(title, meta, lines) {
  let md = `# ${title}\n\n*${meta}*\n\n`;
  for (const g of groupLines(lines)) {
    const t = g.lines[0].time;
    if (g.kind === 'note') md += `> **${t} · Note:** ${g.lines[0].text}\n\n`;
    else if (g.kind === 'bookmark') md += `**${t} · ★ Bookmark**${g.lines[0].text ? ' ' + g.lines[0].text : ''}\n\n`;
    else md += `**${t}** ${g.lines.map(l => l.text).join(' ')}\n\n`;
  }
  return md;
}

const plainText = lines => lines.map(l => `[${l.time}] ` + (l.kind === 'note' ? 'Note: ' : l.kind === 'bookmark' ? '★ Bookmark ' : '') + l.text).join('\n');

// =====================================================================
// 3. Status
// =====================================================================

function setLed(k, s, text) {
  $(k + 'Led').dataset.s = s; $(k + 'Text').textContent = text;
  if (k === 'br') { $('brStart').hidden = s !== 'off'; $('brQuit').hidden = !(s === 'ok' && !recording()); }
}

// One command to the Audio Bridge: returns its JSON reply, or null if it isn't running.
function bridgeCmd(cmd, ms = 4000) {
  return new Promise(res => {
    let ws;
    try { ws = new WebSocket(BRIDGE + cmd); } catch (e) { return res(null); }
    const t = setTimeout(() => { ws.close(); res(null); }, ms);
    ws.onmessage = e => { clearTimeout(t); ws.close(); try { res(JSON.parse(e.data)); } catch (er) { res(null); } };
    ws.onerror = () => { clearTimeout(t); res(null); };
  });
}
// The browser can't run a .bat file. audio-bridge.bat registers an "mcbridge:" link
// that starts the bridge hidden; the browser asks once before opening it.
function launchBridge() { location.href = 'mcbridge:start'; }

async function health() {
  const up = await loadFiles();
  if (up && !models.length) loadConfig().catch(() => {});
  if (up && phase === 'idle' && !events) openEvents();          // a recording started in another tab
  if (up) getJSON('/api/trash').then(t => $('trashCount').textContent = t.length ? t.length : '').catch(() => {});
  if (recording()) return;
  const b = await bridgeCmd('ping', 1500);
  setLed('br', b ? 'ok' : 'off', b ? 'Audio Bridge running' : 'Audio Bridge off. Starts when you record.');
  if (phase === 'idle') sourceHint(!!b);
}

$('brStart').onclick = () => { launchBridge(); setTimeout(health, 3000); };
$('brQuit').onclick = async () => {
  const r = await bridgeCmd('quit');
  toast(r && r.ok ? 'Audio Bridge stopped' : (r && r.error) || 'Could not stop the Audio Bridge');
  setTimeout(health, 800);
};

// =====================================================================
// 4. Library
// =====================================================================

let files = [], folders = [], filesKey = '', viewing = null, searchHits = [], dragName = null;
const openFolders = new Set(JSON.parse(pref('open-folders') || '[]'));

async function loadFiles() {
  let data;
  try { data = await getJSON('/api/transcripts'); }
  catch (e) { setLed('srv', 'bad', 'Server offline. Open Docker Desktop.'); return false; }
  setLed('srv', 'ok', 'Server running');
  const key = JSON.stringify(data);
  if (key !== filesKey) { files = data.files; folders = data.folders; filesKey = key; renderFiles(); if (viewing) fillFolderSelect(); }
  return true;
}

function dayLabel(d) {
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const x = new Date(d); x.setHours(0, 0, 0, 0);
  const diff = Math.round((today - x) / 864e5);
  if (diff === 0) return 'Today';
  if (diff === 1) return 'Yesterday';
  return d.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short', year: d.getFullYear() === today.getFullYear() ? undefined : 'numeric' });
}

function fileButton(f) {
  const d = f.started ? new Date(f.started) : null;
  const time = d ? d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' }) : '';
  const meta = f.active ? '<span class="live-tag">Recording now</span>' : esc([time, plural(f.lines, 'line')].filter(Boolean).join(' · '));
  return `<button class="file${viewing === f.name ? ' sel' : ''}" data-name="${esc(f.name)}" draggable="${!f.active}">
    <span class="ft">${esc(f.title || 'Untitled meeting')}</span><span class="fm">${meta}</span></button>`;
}

function renderFiles() {
  const q = $('filter').value.trim().toLowerCase();
  let html = '';
  if (q) {
    const byTitle = files.filter(f => f.title.toLowerCase().includes(q));
    html += `<div class="group">Titles</div>` + (byTitle.map(fileButton).join('') || '<p class="files-empty">No titles match.</p>');
    if (q.length >= 2) {
      html += `<div class="group">Found in text</div>`;
      html += searchHits.map(h => `<button class="file" data-name="${esc(h.name)}" data-time="${esc(h.time)}">
        <span class="ft">${esc(h.title || 'Untitled meeting')}</span>
        <span class="fm">${esc(h.time)} · ${highlight(h.text.replace(/^>> NOTE: /, 'Note: ').replace(/^>> BOOKMARK:? ?/, '★ '), q)}</span></button>`).join('') || '<p class="files-empty">No text matches.</p>';
    }
    $('files').innerHTML = html; return;
  }
  html += `<div class="group">Folders <button class="link" id="newFolder">+ New folder</button></div>`;
  for (const name of folders) {
    const inside = files.filter(f => f.folder === name), open = openFolders.has(name);
    html += `<div class="folder" data-folder="${esc(name)}"><span class="caret">${open ? '▾' : '▸'}</span>${esc(name)}
      <span class="n">${inside.length}</span><span class="acts"><button class="link" data-rename-folder="${esc(name)}">Rename</button>
      <button class="link" data-delete-folder="${esc(name)}">Delete</button></span></div>`;
    if (open) html += `<div class="folder-files">${inside.map(fileButton).join('') || '<p class="files-empty">Drag transcripts here.</p>'}</div>`;
  }
  if (!folders.length) html += '<p class="files-empty">Create a folder, then drag transcripts into it.</p>';
  const loose = files.filter(f => !f.folder);
  html += `<div class="group" data-folder="">Recent</div>`;
  let last = '';
  for (const f of loose) {
    const g = f.started ? dayLabel(new Date(f.started)) : 'Other';
    if (g !== last) { html += `<div class="subgroup">${esc(g)}</div>`; last = g; }
    html += fileButton(f);
  }
  if (!files.length) html += '<p class="files-empty">Transcripts you record will appear here.</p>';
  $('files').innerHTML = html;
}

function highlight(text, q) {
  const i = text.toLowerCase().indexOf(q);
  if (i < 0) return esc(text);
  const from = Math.max(0, i - 30);
  return (from ? '…' : '') + esc(text.slice(from, i)) + '<mark>' + esc(text.slice(i, i + q.length)) + '</mark>' + esc(text.slice(i + q.length, i + 120));
}

let searchTimer;
$('filter').oninput = () => {
  renderFiles();
  clearTimeout(searchTimer);
  const q = $('filter').value.trim();
  if (q.length < 2) return;
  searchTimer = setTimeout(async () => {
    try { searchHits = await getJSON('/api/search?q=' + encodeURIComponent(q)); } catch (e) { searchHits = []; }
    renderFiles();
  }, 300);
};

$('files').onclick = async e => {
  const t = e.target;
  if (t.id === 'newFolder') {
    const name = await dlg({ title: 'New folder', input: '', ok: 'Create' });
    if (name) { try { await api('/api/folders', { method: 'POST', json: { name } }); openFolders.add(name); await loadFiles(); } catch (er) { toast(er.message); } }
    return;
  }
  if (t.dataset.renameFolder) {
    const old = t.dataset.renameFolder, name = await dlg({ title: 'Rename folder', input: old, ok: 'Rename' });
    if (name) { try { await api('/api/folders/' + encodeURIComponent(old), { method: 'PATCH', json: { name } }); await loadFiles(); } catch (er) { toast(er.message); } }
    return;
  }
  if (t.dataset.deleteFolder) {
    const ok = await dlg({ title: `Delete the folder “${t.dataset.deleteFolder}”?`, text: 'Only the folder is removed. Its transcripts move back to Recent.', ok: 'Delete folder', danger: true });
    if (ok) { await api('/api/folders/' + encodeURIComponent(t.dataset.deleteFolder), { method: 'DELETE' }); await loadFiles(); }
    return;
  }
  const folder = t.closest('.folder');
  if (folder) {
    const n = folder.dataset.folder;
    openFolders.has(n) ? openFolders.delete(n) : openFolders.add(n);
    pref('open-folders', JSON.stringify([...openFolders])); renderFiles(); return;
  }
  const b = t.closest('.file'); if (!b) return;
  const f = files.find(x => x.name === b.dataset.name);
  if (f && f.active) showView('live'); else openFile(b.dataset.name, b.dataset.time);
};

// Drag a transcript onto a folder (or onto "Recent" to take it out of its folder).
$('files').addEventListener('dragstart', e => { const b = e.target.closest('.file'); dragName = b && b.dataset.name; });
$('files').addEventListener('dragover', e => {
  const target = dragName && e.target.closest('[data-folder]');
  document.querySelectorAll('.drop-target').forEach(x => x !== target && x.classList.remove('drop-target'));
  if (target) { e.preventDefault(); target.classList.add('drop-target'); }
});
$('files').addEventListener('drop', async e => {
  const target = e.target.closest('[data-folder]');
  document.querySelectorAll('.drop-target').forEach(x => x.classList.remove('drop-target'));
  if (!target || !dragName) return;
  e.preventDefault();
  try {
    await api('/api/transcripts/' + encodeURIComponent(dragName), { method: 'PATCH', json: { folder: target.dataset.folder } });
    if (target.dataset.folder) openFolders.add(target.dataset.folder);
    await loadFiles(); if (viewing === dragName) fillFolderSelect();
  } catch (er) { toast(er.message); }
  dragName = null;
});
$('files').addEventListener('dragend', () => { dragName = null; document.querySelectorAll('.drop-target').forEach(x => x.classList.remove('drop-target')); });

// =====================================================================
// 5. Viewer
// =====================================================================

let doc = null;   // the open transcript: { name, title, raw, head, lines, start, hasAudio }

async function openFile(name, jumpTo) {
  if (editing() && !await leaveEdit()) return;
  let raw;
  try { raw = await (await api('/api/transcripts/' + encodeURIComponent(name))).text(); }
  catch (e) { toast('Could not open it: ' + e.message); loadFiles(); return; }
  if (!files.some(x => x.name === name)) await loadFiles();      // e.g. a transcript saved a moment ago
  const f = files.find(x => x.name === name) || { title: name, audio: false };
  doc = { name, title: f.title || 'Untitled meeting', raw, hasAudio: f.audio, ...parseTranscript(raw, name) };
  viewing = name;
  showView('viewer'); viewing = name; renderFiles();
  $('vTitle').textContent = doc.title;
  $('vMeta').textContent = docMeta();
  fillFolderSelect();
  renderTranscript($('vtx'), doc.lines);
  if (!doc.lines.length) $('vtx').innerHTML = '<div class="empty"><p>This transcript has no lines.</p></div>';
  $('vtx').classList.toggle('has-audio', doc.hasAudio);
  loadAudio();
  $('vDoc').scrollTop = 0;
  if (jumpTo) {
    const el = [...$('vtx').querySelectorAll('[data-sec]')].find(x => doc.lines.some(l => l.time === jumpTo && +x.dataset.sec === l.sec));
    if (el) { el.scrollIntoView({ block: 'center' }); el.classList.add('flash'); }
  }
}

function docMeta() {
  return [(doc.head[0] || '').replace(/^Meeting transcript - /, ''), (doc.head[1] || '').replace(/ \| /g, ' · ')].filter(Boolean).join('  ·  ');
}

function docSeconds() {
  return isFinite(audio.duration) && audio.duration > 0 ? audio.duration : (doc.lines.length ? doc.lines[doc.lines.length - 1].sec : 0);
}
const updateViewStats = () => { if (doc) $('vStats').textContent = stats(doc.lines, docSeconds()); };

function fillFolderSelect() {
  const f = files.find(x => x.name === viewing);
  $('vFolder').innerHTML = '<option value="">No folder</option>' + folders.map(n => `<option>${esc(n)}</option>`).join('');
  $('vFolder').value = f ? f.folder : '';
}
$('vFolder').onchange = async () => {
  try { await api('/api/transcripts/' + encodeURIComponent(viewing), { method: 'PATCH', json: { folder: $('vFolder').value } }); await loadFiles(); toast('Moved'); }
  catch (e) { toast(e.message); }
};

$('vRename').onclick = async () => {
  const t = await dlg({ title: 'Rename transcript', text: 'English letters, numbers, spaces and dashes.', input: doc.title, ok: 'Rename' });
  if (t === null) return;
  try {
    const r = await (await api('/api/transcripts/' + encodeURIComponent(viewing), { method: 'PATCH', json: { title: t } })).json();
    await loadFiles(); await openFile(r.name); toast('Renamed');
  } catch (e) { toast('Could not rename: ' + e.message); }
};

$('vDelete').onclick = async () => {
  const ok = await dlg({ title: `Move “${doc.title}” to the trash?`, text: 'You can restore it from Trash for 10 days. After that it is deleted for good, with its audio.', ok: 'Move to trash', danger: true });
  if (!ok) return;
  try { await api('/api/transcripts/' + encodeURIComponent(viewing), { method: 'DELETE' }); }
  catch (e) { toast('Could not delete: ' + e.message); return; }
  audio.pause(); await loadFiles(); showView('live'); toast('Moved to trash'); health();
};

// Edit mode: only after clicking Edit. Nothing is saved until Save.
const editing = () => !$('vEditor').hidden;
function setEditing(on) {
  $('vEditor').hidden = !on; $('vDoc').hidden = on;
  $('vActions').hidden = on; $('vEditActions').hidden = !on;
}
$('vEdit').onclick = () => {
  if (files.find(x => x.name === viewing && x.active)) return toast('This transcript is still being recorded');
  audio.pause(); $('vEditor').value = doc.raw; setEditing(true); $('vEditor').focus();
};
async function leaveEdit() {
  if ($('vEditor').value !== doc.raw && !await dlg({ title: 'Discard your changes?', ok: 'Discard', danger: true, cancel: 'Keep editing' })) return false;
  setEditing(false); return true;
}
$('vCancel').onclick = leaveEdit;
$('vSave').onclick = async () => {
  try { await api('/api/transcripts/' + encodeURIComponent(viewing), { method: 'PUT', json: { text: $('vEditor').value } }); }
  catch (e) { return toast('Could not save: ' + e.message); }
  setEditing(false); await openFile(viewing); toast('Saved. The first version is kept as a backup.');
};

// Share & export menu
$('vShare').onclick = e => { e.stopPropagation(); $('shareMenu').hidden = !$('shareMenu').hidden; };
document.addEventListener('click', () => $('shareMenu').hidden = true);
const docMarkdown = () => toMarkdown(doc.title, docMeta(), doc.lines);
const AI_PROMPT = 'Summarize this meeting transcript: key points, decisions, action items with owners, and open questions.\n\n';

$('shareMenu').onclick = async e => {
  const act = e.target.dataset.act; if (!act) return;
  const base = viewing.replace(/\.txt$/, '');
  if (act === 'copy') copyText(plainText(doc.lines));
  else if (act === 'copy-md') copyText(docMarkdown(), 'Copied as Markdown');
  else if (act === 'dl-md') downloadBlob(docMarkdown(), base + '.md', 'text/markdown');
  else if (act === 'dl-txt') downloadBlob(doc.raw, viewing);
  else if (act === 'obsidian') {
    // Obsidian creates a new note from the clipboard (the transcript is too long for a link).
    if (await copyText(docMarkdown(), 'Opening Obsidian…'))
      location.href = 'obsidian://new?name=' + encodeURIComponent(doc.title) + '&clipboard=true';
  }
  else if (act === 'notion') { if (await copyText(docMarkdown(), 'Copied. Paste it into a Notion page with Ctrl+V.')) window.open('https://www.notion.so/', '_blank', 'noopener'); }
  else if (act === 'ai') copyText(AI_PROMPT + docMarkdown(), 'Copied with a summary request. Paste it into your AI chat.');
  else if (act === 'share') {
    try { await navigator.share({ title: doc.title, files: [new File([docMarkdown()], base + '.md', { type: 'text/markdown' })] }); } catch (er) {}
  }
};
try { $('shareNative').hidden = !(navigator.canShare && navigator.canShare({ files: [new File(['x'], 'x.md', { type: 'text/markdown' })] })); } catch (e) {}

// =====================================================================
// 6. Player
// =====================================================================

const audio = $('audio');
let spans = [], nowSpan = null;
const SPEEDS = [1, 1.25, 1.5, 2, 0.75];

function loadAudio() {
  $('player').hidden = !doc.hasAudio;
  audio.pause();
  if (doc.hasAudio) { audio.src = '/api/transcripts/' + encodeURIComponent(doc.name) + '/audio'; audio.load(); }
  else audio.removeAttribute('src');
  spans = [...$('vtx').querySelectorAll('.s')];
  nowSpan = null;
  drawTicks(); updatePlayer(); updateViewStats();
}

function drawTicks() {
  const total = docSeconds();
  $('ticks').innerHTML = '';
  if (!total) return;
  for (const l of doc.lines.filter(x => x.kind !== 'text')) {
    const t = document.createElement('div');
    t.className = 'tick ' + l.kind; t.style.left = Math.min(100, 100 * l.sec / total) + '%';
    t.title = `${l.time} · ${l.kind === 'note' ? 'Note: ' + l.text : '★ Bookmark' + (l.text ? ' · ' + l.text : '')}`;
    t.dataset.sec = l.sec;
    $('ticks').append(t);
  }
}

function seek(sec) {
  if (!doc || !doc.hasAudio) return;
  audio.currentTime = Math.max(0, sec - 0.5);   // start just before, so the first word isn't cut
  audio.play().catch(() => {});
}

function updatePlayer() {
  const total = docSeconds(), cur = audio.currentTime || 0;
  $('pCur').textContent = duration(cur); $('pDur').textContent = duration(total);
  $('pFill').style.width = total ? Math.min(100, 100 * cur / total) + '%' : '0';
  $('playBtn').classList.toggle('playing', !audio.paused);
  $('playBtn').setAttribute('aria-label', audio.paused ? 'Play' : 'Pause');
  // highlight the sentence being played, and keep it in view
  let cand = null;
  for (const s of spans) { if (+s.dataset.sec <= cur + 0.3) cand = s; else break; }
  if (cand !== nowSpan) {
    if (nowSpan) nowSpan.classList.remove('now');
    nowSpan = audio.paused && !cur ? null : cand;
    if (nowSpan) {
      nowSpan.classList.add('now');
      const r = nowSpan.getBoundingClientRect(), box = $('vDoc').getBoundingClientRect();
      if (!audio.paused && (r.top < box.top || r.bottom > box.bottom)) nowSpan.scrollIntoView({ block: 'center', behavior: 'smooth' });
    }
  }
}

$('playBtn').onclick = () => audio.paused ? audio.play().catch(() => {}) : audio.pause();
audio.addEventListener('timeupdate', updatePlayer);
audio.addEventListener('play', updatePlayer);
audio.addEventListener('pause', updatePlayer);
audio.addEventListener('loadedmetadata', () => { drawTicks(); updatePlayer(); updateViewStats(); });
$('track').onclick = e => {
  if (e.target.classList.contains('tick')) return seek(+e.target.dataset.sec);
  const r = $('track').getBoundingClientRect();
  seek(docSeconds() * (e.clientX - r.left) / r.width + 0.5);
};
$('speedBtn').onclick = () => {
  const next = SPEEDS[(SPEEDS.indexOf(audio.playbackRate) + 1) % SPEEDS.length];
  audio.playbackRate = next; $('speedBtn').textContent = next + '×';
};
// Click a time, a sentence, a "check audio" chip or an unsure word to hear that moment.
$('vtx').onclick = e => {
  const el = e.target.closest('[data-sec]');
  if (el) seek(+el.dataset.sec);
};

// =====================================================================
// 7. Recorder
// Phases: idle → starting → recording → finishing → done.
// The server owns the recording; this page only starts it, follows it and stops it,
// so closing or reloading the page doesn't stop a Laptop-audio recording.
// =====================================================================

const EMPTY = `<div class="empty"><h3>Ready when you are</h3><p>Choose where the sound comes from, then press <b>Start recording</b>.
  Text appears in chunks every 15 to 25 seconds. During the meeting you can add bookmarks and notes.</p></div>`;

let models = [], phase = 'idle', sess = null, events = null, source = 'bridge';
let liveLines = [], modelReady = false, pending = 0, startedAt = 0, lastSoundAt = 0, quietShown = false;
let armed = false, armTimer, knownDevices = null, lostWarned = false, devicePoll = null;
// only used when sharing a tab: the page itself captures and sends the audio
let audioWs = null, ctx = null, display = null, micStream = null, sendBuf = [], sendLen = 0;

const recording = () => phase === 'starting' || phase === 'recording';

async function loadConfig() {
  const c = await getJSON('/api/config');
  models = c.models;
  for (const sel of document.querySelectorAll('.model-select')) {
    const keep = sel.value || pref('model');
    sel.innerHTML = models.map(m => `<option value="${m.id}">${DESC[m.id] || m.id}${m.downloaded ? '' : ' · needs ' + size(m.bytes) + ' download'}</option>`).join('');
    sel.value = models.some(m => m.id === keep) ? keep : c.default;
  }
  modelHint();
}
function modelHint() {
  const m = models.find(x => x.id === $('model').value);
  $('modelHint').textContent = !m ? '' : m.downloaded ? 'Downloaded. Works offline.'
    : `Downloads once (${size(m.bytes)}) the first time you use it. That can take several minutes.`;
}

function sourceHint(bridgeUp) {
  const v = document.querySelector('input[name=source]:checked').value;
  $('sourceHint').textContent = v === 'share'
    ? 'You’ll pick a browser tab and tick “Also share tab audio”. Keep this page open while recording.'
    : 'Records everything this laptop plays (Meet, Teams, Zoom, YouTube).' +
      (bridgeUp === false ? ' The Audio Bridge is off; it starts when you press Start recording.' : ' You can close this page while it records.');
}

function setStep(k, s, detail = '', pct = null) {
  const li = document.querySelector(`[data-step="${k}"]`);
  li.dataset.s = s; li.querySelector('small').textContent = detail;
  const p = li.querySelector('.prog');
  if (p) {
    p.hidden = pct === null;
    p.classList.toggle('indet', pct === 'indet');
    p.firstElementChild.style.width = typeof pct === 'number' ? pct + '%' : '';
  }
}

function render() {
  const b = $('recBtn'); let label;
  b.className = 'rec'; b.disabled = false;
  if (phase === 'idle') label = 'Start recording';
  else if (phase === 'starting') { b.classList.add('stop'); b.disabled = true; label = 'Starting…'; }
  else if (phase === 'recording') { b.classList.add('stop'); if (armed) b.classList.add('armed'); label = armed ? 'Click again to stop' : 'Stop'; }
  else if (phase === 'finishing') { b.classList.add('stop'); b.disabled = true; label = 'Saving…'; }
  else { b.classList.add('new'); label = 'New recording'; }
  $('recLabel').textContent = label;
  $('setup').hidden = phase !== 'idle';           // settings (model, language) are locked while recording
  $('steps').hidden = phase === 'idle';
  $('title').readOnly = phase !== 'idle';
  $('clock').hidden = phase === 'idle' || phase === 'starting';
  $('meter').hidden = phase !== 'recording';
  $('markbar').hidden = phase !== 'recording';
  $('devPick').hidden = !(phase === 'recording' && source === 'bridge');
  const live = recording();
  $('navRec').classList.toggle('live', live);
  $('navRecText').textContent = live ? 'Recording now' : phase === 'finishing' ? 'Saving…' : 'Recorder';
  $('openSaved').hidden = !(phase === 'done' && sess && sess.file);
  document.title = (live ? '● Recording · ' : '') + 'Meeting Companion';
  updateLiveStats();
}

function updateLiveStats() {
  $('liveStats').textContent = phase === 'idle' ? '' : stats(liveLines, phase === 'recording' ? (Date.now() - startedAt) / 1000 : (liveLines.length ? liveLines[liveLines.length - 1].sec : 0));
}

function showPending() {
  let el = $('pendingLine');
  const show = (phase === 'recording' && pending > 0) || phase === 'finishing';
  if (!show) { if (el) el.remove(); return; }
  if (!el) { el = document.createElement('p'); el.id = 'pendingLine'; el.className = 'pending'; }
  $('tx').append(el);   // always last
  el.textContent = phase === 'finishing' ? 'Transcribing the last part…' : 'Transcribing…';
}

function addLiveLine(raw) {
  const l = makeLine(raw.time, raw.kind === 'note' ? '>> NOTE: ' + raw.text : raw.kind === 'bookmark' ? '>> BOOKMARK' + (raw.text ? ': ' + raw.text : '') : raw.text);
  setOffsets([l], sess.audio_start);
  liveLines.push(l);
  const box = $('tx'), scroller = box.parentElement;
  const atBottom = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 80;
  const empty = box.querySelector('.empty'); if (empty) empty.remove();
  box.insertBefore(paraEl({ kind: l.kind, lines: [l] }), $('pendingLine'));
  if (atBottom) scroller.scrollTop = scroller.scrollHeight;
  updateLiveStats();
}

function updateListen() {
  if (phase !== 'recording') return;
  let t = !modelReady ? 'Recording. Text appears once the model is ready.'
    : pending > 0 ? `Listening · transcribing ${plural(pending, 'chunk')}` : 'Listening';
  if (modelReady && pending >= 4) t += '. This computer is falling behind: choose Fast next time.';
  setStep('listen', 'live', t);
}

function resetSession() {
  sess = null; liveLines = []; modelReady = false; pending = 0; quietShown = false;
  knownDevices = null; lostWarned = false;
  for (const k of ['audio', 'model', 'listen', 'save']) setStep(k, 'wait');
  $('tx').innerHTML = EMPTY; notice('');
}

// ---- events from the server (also used when the page is reopened mid-recording) ----

function openEvents() {
  const ws = new WebSocket(`ws://${location.host}/ws/events`);
  events = ws;
  ws.onmessage = e => onEvent(JSON.parse(e.data));
  ws.onclose = async () => {
    if (events === ws) events = null;
    if (!recording() && phase !== 'finishing') return;
    // lost the server mid-recording: try to reconnect for a while (e.g. a short Docker hiccup)
    for (let i = 0; i < 10 && (recording() || phase === 'finishing'); i++) {
      await sleep(2000);
      try { if (await getJSON('/api/session')) { openEvents(); return; } else break; } catch (er) {}
    }
    if (recording() || phase === 'finishing') {
      cleanupShare(); phase = 'done'; cue();
      setStep('save', 'error', 'Lost the connection to the server');
      notice('Lost the connection to the server. Lines that appeared are in the saved transcript. Check that Docker Desktop is running.', 'bad');
      render(); showPending(); loadFiles();
    }
  };
}

function onEvent(m) {
  const name = sess ? (LABEL[sess.model] || sess.model) : '';
  const info = sess && models.find(x => x.id === sess.model);
  if (m.type === 'none') { events && events.close(); events = null; return; }
  if (m.type === 'snapshot') return joinSession(m);
  if (!sess) return;
  if (m.type === 'status') {
    if (m.state === 'downloading')
      setStep('model', 'active', `Downloading the ${name} model: ${m.pct}%${info ? ' of ' + size(info.bytes) : ''}. Keep the app running.`, m.pct);
    else if (m.state === 'loading') setStep('model', 'active', `Loading the ${name} model…`, 'indet');
    else if (m.state === 'ready') {
      modelReady = true;
      if (info && !info.downloaded) { info.downloaded = true; loadConfig().catch(() => {}); }
      setStep('model', 'done', name + ' model ready'); updateListen();
    } else if (m.state === 'finishing') enterFinishing();
  }
  else if (m.type === 'level') {
    $('level').style.width = Math.min(100, m.v * 400) + '%';
    if (m.v > 0.006) lastSoundAt = Date.now();
  }
  else if (m.type === 'backlog') { pending = m.n; updateListen(); showPending(); }
  else if (m.type === 'line') addLiveLine(m);
  else if (m.type === 'error') notice(m.msg, 'warn');
  else if (m.type === 'fatal') {
    setStep('model', 'error', m.msg);
    notice(m.msg + '. The audio is still being saved. Check your internet connection if the model was downloading.', 'bad');
    cue();
  }
  else if (m.type === 'source_lost' && phase === 'recording') {
    cue();
    notice((source === 'bridge' ? 'The Audio Bridge stopped (was it closed?)' : 'Sharing ended') + '. Everything recorded so far is being saved.', 'bad');
  }
  else if (m.type === 'done') {
    phase = 'done'; pending = 0; sess.file = m.file; cleanupShare(); stopDevicePoll();
    setStep('listen', 'done', 'Recorded ' + duration((Date.now() - startedAt) / 1000));
    setStep('save', m.file ? 'done' : 'error', m.file ? plural(liveLines.filter(l => l.kind === 'text').length, 'line') + ' saved to your library' : 'Nothing was said, so nothing was saved.');
    render(); showPending(); loadFiles(); health();
  }
}

// Show a session that is already running (just started, or the page was reopened).
function joinSession(s) {
  const fresh = phase === 'idle';
  sess = s; source = s.source;
  if (fresh) {
    resetSession(); sess = s; $('tx').innerHTML = '';
    $('title').value = s.title.replace(/_/g, ' ');
    setStep('audio', 'done', source === 'bridge' ? 'Laptop audio (Audio Bridge)' : 'Shared tab');
    showView('live');
  }
  startedAt = Date.now() - s.elapsed * 1000; lastSoundAt = Date.now();
  liveLines = []; $('tx').innerHTML = '';
  for (const l of s.lines) addLiveLine(l);
  pending = s.backlog; modelReady = s.state === 'ready';
  phase = s.finishing ? 'finishing' : 'recording';
  if (modelReady) setStep('model', 'done', (LABEL[s.model] || s.model) + ' model ready');
  else onEvent({ type: 'status', state: s.state, pct: s.pct });
  if (phase === 'finishing') enterFinishing(); else { setStep('listen', 'live', ''); updateListen(); }
  if (source === 'bridge' && phase === 'recording') startDevicePoll();
  render(); showPending();
}

function enterFinishing() {
  if (phase === 'recording') phase = 'finishing';
  setStep('listen', 'done', 'Recorded ' + duration((Date.now() - startedAt) / 1000));
  setStep('save', 'active', modelReady ? 'Transcribing the last part, then saving…' : 'Will finish once the model is ready…', 'indet');
  render(); showPending();
}

// ---- start / stop ----

async function start() {
  source = document.querySelector('input[name=source]:checked').value;
  pref('src', source); pref('lang', $('lang').value); pref('model', $('model').value); pref('mic', $('mic').checked ? '1' : '');
  notice('');
  const modelId = $('model').value, m = models.find(x => x.id === modelId);
  if (!m) return notice('Can’t reach the server. Open Docker Desktop, wait until it says it’s running, then try again.', 'bad');
  if (!m.downloaded && !await dlg({ title: `Download the ${LABEL[m.id]} model first?`,
      text: `This is a one-time ${size(m.bytes)} download and can take several minutes. Recording starts right away; the text catches up once the download finishes.`,
      ok: 'Download and start' })) return;
  if (source === 'share' && !(navigator.mediaDevices && navigator.mediaDevices.getDisplayMedia))
    return notice('This browser can’t share tab audio. Use Chrome, Edge or Brave, or choose Laptop audio.', 'bad');

  phase = 'starting'; resetSession(); $('tx').innerHTML = ''; render(); showView('live');
  // the browser only allows sharing right after a click, so ask first when sharing a tab
  if (source === 'share') {
    setStep('audio', 'active', 'Pick the meeting tab and tick “Also share tab audio”.');
    try {
      ctx = new AudioContext({ sampleRate: 16000 });
      display = await navigator.mediaDevices.getDisplayMedia({
        video: true, audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
        systemAudio: 'include', selfBrowserSurface: 'exclude', surfaceSwitching: 'include' });
    } catch (e) { return abort('Sharing was cancelled, so nothing is being recorded.'); }
    if (!display.getAudioTracks().length)
      return abort('No sound was shared. In the share window choose a tab and tick “Also share tab audio”, or switch the source to Laptop audio.');
  }

  const langSel = $('lang').value;
  let s;
  try {
    s = await (await api('/api/session', { method: 'POST', json: {
      model: modelId, lang: langSel === 'translate' ? 'auto' : langSel, task: langSel === 'translate' ? 'translate' : 'transcribe',
      title: $('title').value, tz: -new Date().getTimezoneOffset(), source } })).json();
  } catch (e) { return abort('Could not start: ' + e.message); }
  sess = s;

  if (source === 'bridge') {
    setStep('audio', 'active', 'Connecting to the Audio Bridge…');
    let up = await bridgeCmd('ping', 1500);
    if (!up) {
      setStep('audio', 'active', 'Starting the Audio Bridge… If the browser asks to open it, click Open.');
      launchBridge();
      for (let i = 0; i < 25 && !up; i++) { await sleep(800); up = await bridgeCmd('ping', 800); }
    }
    if (!up) return abort('The Audio Bridge didn’t start. Double-click audio-bridge.bat in the meeting-companion folder once (that sets up this button), then try again.', true);
    const r = await bridgeCmd(`start?session=${encodeURIComponent(s.id)}&mic=${$('mic').checked ? 1 : 0}`, 15000);
    if (!r || !r.ok) return abort('The Audio Bridge could not start recording: ' + ((r && r.error) || 'no answer'), true);
    setStep('audio', 'done', 'Laptop audio: ' + deviceLabel(r.device) + ($('mic').checked ? ' + your mic' : ''));
  } else {
    try { await startShareAudio(s.id); }
    catch (e) { return abort('Could not start audio capture: ' + e.message, true); }
    setStep('audio', 'done', 'Shared tab' + (micStream ? ' + your mic' : ''));
  }
  phase = 'idle';          // joinSession() takes it from here, with the server's snapshot
  openEvents();
}

async function abort(msg, stopServer) {
  if (stopServer) api('/api/session/stop', { method: 'POST' }).catch(() => {});
  cleanupShare(); phase = 'idle'; resetSession(); render(); notice(msg, 'bad');
}

async function stop() {
  if (phase !== 'recording') return;
  armed = false; clearTimeout(armTimer);
  flushShareAudio();
  try { await api('/api/session/stop', { method: 'POST' }); }
  catch (e) { notice('Could not reach the server to stop: ' + e.message, 'bad'); return; }
  enterFinishing();
}

$('recBtn').onclick = () => {
  if (phase === 'idle') return start();
  if (phase === 'done') { phase = 'idle'; resetSession(); $('title').value = ''; render(); return; }
  if (phase !== 'recording') return;
  // two clicks to stop, so a stray click can't end a meeting recording
  if (armed) return stop();
  armed = true; render();
  clearTimeout(armTimer); armTimer = setTimeout(() => { armed = false; render(); }, 3000);
};
$('openSaved').onclick = () => sess && sess.file && openFile(sess.file);

// ---- bookmarks and notes ----

async function addMark(kind, text = '') {
  try { await api('/api/session/mark', { method: 'POST', json: { kind, text } }); return true; }
  catch (e) { toast(e.message); return false; }
}
$('bookmarkBtn').onclick = async () => { if (await addMark('bookmark')) toast('Bookmarked'); };
$('noteInput').onkeydown = async e => {
  if (e.key !== 'Enter' || !$('noteInput').value.trim()) return;
  if (await addMark('note', $('noteInput').value)) $('noteInput').value = '';
};

// ---- audio devices (Laptop audio only) ----

const deviceLabel = n => (n || 'default device').replace(/\s*\[Loopback\]$/, '');

function startDevicePoll() { stopDevicePoll(); pollDevices(); devicePoll = setInterval(pollDevices, 8000); }
function stopDevicePoll() { clearInterval(devicePoll); devicePoll = null; }

async function pollDevices() {
  if (phase !== 'recording' || source !== 'bridge') return;
  const d = await bridgeCmd('devices', 15000);
  if (!d || !d.ok || !d.devices) return;
  const sel = $('devSelect');
  if (document.activeElement !== sel) {
    sel.innerHTML = d.devices.map(n => `<option value="${esc(n)}">${esc(deviceLabel(n))}</option>`).join('');
    sel.value = d.device;
  }
  const added = knownDevices ? d.devices.filter(n => !knownDevices.has(n)) : [];
  knownDevices = new Set(d.devices);
  if (d.lost && !lostWarned) {
    lostWarned = true; cue();
    const other = d.devices.find(n => n !== d.device) || d.default;
    const ok = await dlg({ title: 'Your audio device was disconnected',
      text: `${deviceLabel(d.device)} stopped. The recording continues, but no sound is captured until you switch.` + (other ? ` Switch to ${deviceLabel(other)}?` : ''),
      ok: other ? 'Switch' : 'OK', cancel: 'Not now' });
    if (ok && other) switchDevice(other);
  } else if (added.length) {
    const ok = await dlg({ title: 'New audio device connected',
      text: `${deviceLabel(added[0])} was just connected. Record from it instead of ${deviceLabel(d.device)}?`,
      ok: 'Switch', cancel: 'Keep current' });
    if (ok) switchDevice(added[0]);
  }
}

async function switchDevice(name) {
  const r = await bridgeCmd('switch?device=' + encodeURIComponent(name), 8000);
  if (r && r.ok) { lostWarned = false; toast('Now recording from ' + deviceLabel(r.device)); $('devSelect').value = r.device; }
  else toast('Could not switch the audio device');
}
$('devSelect').onchange = () => switchDevice($('devSelect').value);

// ---- "Share a tab": the page captures the tab's sound and sends it to the server ----

const WORKLET = `
class Cap extends AudioWorkletProcessor {
  process(inputs) {
    const inp = inputs[0];
    if (inp && inp.length) {
      const n = inp[0].length, out = new Float32Array(n);
      for (const ch of inp) for (let i = 0; i < n; i++) out[i] += ch[i] / inp.length;
      this.port.postMessage(out, [out.buffer]);
    }
    return true;
  }
}
registerProcessor('cap', Cap);`;

async function startShareAudio(sessionId) {
  await ctx.resume();
  await ctx.audioWorklet.addModule(URL.createObjectURL(new Blob([WORKLET], { type: 'application/javascript' })));
  const node = new AudioWorkletNode(ctx, 'cap');
  ctx.createMediaStreamSource(new MediaStream(display.getAudioTracks())).connect(node);
  display.getTracks().forEach(t => t.onended = () => phase === 'recording' && stop());
  if ($('mic').checked) {
    try {
      micStream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
      ctx.createMediaStreamSource(micStream).connect(node);
    } catch (e) { notice('Your microphone isn’t available, so only the meeting audio is recorded.', 'warn'); }
  }
  const mute = ctx.createGain(); mute.gain.value = 0; node.connect(mute).connect(ctx.destination);
  audioWs = new WebSocket(`ws://${location.host}/ws/audio?session=${encodeURIComponent(sessionId)}`);
  audioWs.binaryType = 'arraybuffer';
  await new Promise((res, rej) => { audioWs.onopen = res; audioWs.onerror = () => rej(new Error('the server refused the audio')); });
  sendBuf = []; sendLen = 0;
  node.port.onmessage = e => { sendBuf.push(e.data); sendLen += e.data.length; if (sendLen >= 1600) flushShareAudio(); };
}

function flushShareAudio() {
  if (!sendLen || !audioWs || audioWs.readyState !== 1) return;
  const pcm = new Int16Array(sendLen); let o = 0;
  for (const b of sendBuf) for (let i = 0; i < b.length; i++) pcm[o++] = Math.max(-1, Math.min(1, b[i])) * 32767;
  audioWs.send(pcm.buffer); sendBuf = []; sendLen = 0;
}

function cleanupShare() {
  if (display) display.getTracks().forEach(t => { t.onended = null; t.stop(); });
  if (micStream) micStream.getTracks().forEach(t => t.stop());
  if (ctx && ctx.state !== 'closed') ctx.close();
  if (audioWs) { audioWs.onerror = null; audioWs.close(); }
  display = micStream = ctx = audioWs = null;
}

// ---- once a second: clock, stats, "no sound" warning ----
setInterval(() => {
  if (phase !== 'recording') return;
  $('clock').textContent = duration((Date.now() - startedAt) / 1000);
  updateLiveStats();
  const quiet = Date.now() - lastSoundAt;
  if (quiet > 20000) {
    quietShown = true;
    notice(`No sound for ${Math.round(quiet / 1000)} seconds. Check that the meeting is playing on this laptop` +
      (source === 'bridge' ? ', or pick another device next to “From”.' : '.'), 'warn');
  } else if (quietShown) { quietShown = false; notice(''); }
}, 1000);

window.addEventListener('beforeunload', e => {
  // Laptop-audio recordings keep going without the page; tab sharing and unsaved edits don't.
  if ((recording() && source === 'share') || (editing() && $('vEditor').value !== doc.raw) || importing()) { e.preventDefault(); e.returnValue = ''; }
});

document.querySelectorAll('input[name=source]').forEach(r => r.onchange = () => sourceHint());
$('model').onchange = modelHint;

// =====================================================================
// 8. Import
// =====================================================================

let importFile = null, importXhr = null, importTimer = null;
const importing = () => !!importXhr;

for (const sel of document.querySelectorAll('.lang-select')) sel.innerHTML = LANGS.map(([v, t]) => `<option value="${v}">${t}</option>`).join('');

function chooseImport(f) {
  if (!f) return;
  importFile = f;
  $('dropTitle').textContent = f.name;
  $('dropHint').textContent = size(f.size) + (f.size > 2 * 1024 ** 3 ? ' · too large (2 GB at most)' : ' · click to choose another file');
  $('importBtn').disabled = f.size > 2 * 1024 ** 3;
}
$('fileInput').onchange = () => chooseImport($('fileInput').files[0]);
$('drop').addEventListener('dragover', e => { e.preventDefault(); $('drop').classList.add('drop-target'); });
$('drop').addEventListener('dragleave', () => $('drop').classList.remove('drop-target'));
$('drop').addEventListener('drop', e => { e.preventDefault(); $('drop').classList.remove('drop-target'); chooseImport(e.dataTransfer.files[0]); });

$('importBtn').onclick = () => {
  if (!importFile) return;
  const lang = $('impLang').value;
  const q = new URLSearchParams({ name: importFile.name, title: $('impTitle').value, model: $('impModel').value,
    lang: lang === 'translate' ? 'auto' : lang, task: lang === 'translate' ? 'translate' : 'transcribe',
    tz: -new Date().getTimezoneOffset() });
  const xhr = new XMLHttpRequest(); importXhr = xhr;      // XHR, because fetch can't report upload progress
  xhr.open('POST', '/api/import?' + q);
  xhr.upload.onprogress = e => showJob({ state: 'uploading', name: importFile.name, step: 'Uploading', pct: Math.round(100 * e.loaded / e.total) });
  xhr.onload = () => {
    importXhr = null;
    if (xhr.status >= 300) { let d = 'Upload failed'; try { d = JSON.parse(xhr.responseText).detail; } catch (e) {} return showJob({ state: 'error', name: importFile.name, error: d }); }
    pollImport();
  };
  xhr.onerror = () => { importXhr = null; showJob({ state: 'error', name: importFile.name, error: 'The upload was interrupted' }); };
  xhr.send(importFile);
  $('importBtn').disabled = true;
};

async function pollImport() {
  clearTimeout(importTimer);
  let j = null;
  try { j = await getJSON('/api/import'); } catch (e) {}
  if (!j) return;
  showJob(j);
  if (j.state === 'uploading' || j.state === 'working') importTimer = setTimeout(pollImport, 1000);
  else loadFiles();
}

function showJob(j) {
  $('job').hidden = false;
  $('jobTitle').textContent = j.name;
  const busy = j.state === 'uploading' || j.state === 'working';
  $('jobStep').textContent = j.state === 'done' ? 'Done. Saved to your library.' : j.state === 'error' ? 'Failed: ' + j.error
    : j.state === 'cancelled' ? 'Cancelled.' : j.step + (j.pct ? ` · ${j.pct}%` : '…');
  $('jobBar').style.width = (j.state === 'done' ? 100 : j.pct || 0) + '%';
  $('jobCancel').hidden = !busy; $('jobOpen').hidden = j.state !== 'done';
  $('jobOpen').onclick = () => j.file && openFile(j.file);
  $('importBtn').disabled = busy || !importFile;
  $('navImportText').textContent = busy ? `Importing… ${j.pct || 0}%` : 'Import a file';
}

$('jobCancel').onclick = async () => {
  if (importXhr) { importXhr.abort(); importXhr = null; showJob({ state: 'cancelled', name: importFile.name }); return; }
  await api('/api/import/cancel', { method: 'POST' }).catch(() => {});
};

// =====================================================================
// 9. Trash and Storage
// =====================================================================

async function loadTrash() {
  let items = [];
  try { items = await getJSON('/api/trash'); } catch (e) {}
  $('trashCount').textContent = items.length || '';
  $('emptyTrash').disabled = !items.length;
  $('trashList').innerHTML = items.length ? items.map(t => `<div class="row">
      <div class="txt"><b>${esc(t.title || 'Untitled meeting')}</b>
      <small>Deleted ${esc(new Date(t.deleted).toLocaleDateString(undefined, { day: 'numeric', month: 'short' }))} · removed for good in ${plural(t.days_left, 'day')}</small></div>
      <button class="btn" data-restore="${esc(t.name)}">Restore</button>
      <button class="btn quiet-danger" data-forever="${esc(t.name)}">Delete forever</button></div>`).join('')
    : '<div class="empty"><p>The trash is empty.</p></div>';
}

$('trashList').onclick = async e => {
  const r = e.target.dataset.restore, f = e.target.dataset.forever;
  try {
    if (r) { await api(`/api/trash/${encodeURIComponent(r)}/restore`, { method: 'POST' }); toast('Restored'); }
    else if (f) {
      if (!await dlg({ title: 'Delete forever?', text: 'The transcript and its audio are removed from this laptop. This can’t be undone.', ok: 'Delete forever', danger: true })) return;
      await api('/api/trash/' + encodeURIComponent(f), { method: 'DELETE' });
    } else return;
  } catch (er) { toast(er.message); }
  loadTrash(); loadFiles();
};
$('emptyTrash').onclick = async () => {
  if (!await dlg({ title: 'Empty the trash?', text: 'Everything in the trash is removed from this laptop, with its audio. This can’t be undone.', ok: 'Empty trash', danger: true })) return;
  await api('/api/trash', { method: 'DELETE' }).catch(e => toast(e.message));
  loadTrash();
};

async function loadStorage() {
  let s;
  try { s = await getJSON('/api/storage'); } catch (e) { $('storageBody').innerHTML = '<p class="hint">The server is offline.</p>'; return; }
  const row = (label, bytes, extra = '') => `<span>${label}</span><span class="num">${size(bytes)}</span><span>${extra}</span>`;
  $('storageBody').innerHTML = `<div class="usage">
    <h3>Your meetings</h3>
    ${row('Transcripts', s.transcripts)}
    ${row('Meeting audio', s.recordings)}
    ${row('Backups of edited transcripts', s.originals)}
    ${row('Trash', s.trash, s.trash ? '<button class="link" data-view-trash>Open trash</button>' : '')}
    <h3>Speech models</h3>
    ${s.models.map(m => row(DESC[m.id] || m.id, m.bytes, m.downloaded ? `<button class="link" data-del-model="${m.id}">Delete</button>` : '<span class="hint">not downloaded</span>')).join('')}
  </div>
  <p class="hint">Deleted models download again the next time you use them. After updating the app, old Docker builds can be
    removed with <code>docker image prune -f</code> in a terminal.</p>`;
}
$('storageBody').onclick = async e => {
  if (e.target.dataset.viewTrash !== undefined) return showView('trash');
  const id = e.target.dataset.delModel; if (!id) return;
  const m = models.find(x => x.id === id);
  if (!await dlg({ title: `Delete the ${LABEL[id]} model?`, text: `Frees ${size(m ? m.bytes : 0)}. It downloads again the next time you choose it.`, ok: 'Delete model', danger: true })) return;
  try { await api('/api/models/' + id, { method: 'DELETE' }); toast('Model deleted'); } catch (er) { toast(er.message); }
  loadStorage(); loadConfig().catch(() => {});
};

// =====================================================================
// 10. Start-up
// =====================================================================

const savedSource = pref('src');
if (savedSource) { const r = document.querySelector(`input[name=source][value="${savedSource}"]`); if (r) r.checked = true; }
if (pref('lang')) { $('lang').value = pref('lang'); $('impLang').value = pref('lang'); }
$('mic').checked = pref('mic') === '1';
sourceHint();
resetSession(); render();
loadConfig().catch(() => {});
pollImport();
health();
setInterval(() => { if (!document.hidden) health(); }, 6000);
