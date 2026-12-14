/* Meeting Companion - page logic. Plain JavaScript, no libraries.

   Sections:
     1. Helpers
     2. Themes                Tape deck, Windows 95, Windows 11, Paper; light or dark
     3. Menus                 menu bar, right-click menus, the share menu
     4. Transcript format     reading .txt transcripts, Markdown export
     5. Status                status bar: app, Audio Bridge, memory
     6. Library               sidebar list, folders, drag and drop (also onto Trash), search, file actions
     7. Home
     8. Viewer                reading, editing a transcript
     9. Player                audio player synced with the text
    10. Recorder              live recording, bookmarks, notes, audio devices
    11. Import                transcribe an audio or video file
    12. Trash
    13. Monitor and Logs
    14. Start-up
*/

// =====================================================================
// 1. Helpers
// =====================================================================

const $ = id => document.getElementById(id);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const VERSION = '3.0';
const LABEL = { 'small': 'Fast', 'medium': 'Balanced', 'large-v3-turbo': 'Most accurate' };
const DESC = { 'small': 'Fast: quickest, misses more words', 'medium': 'Balanced (recommended)', 'large-v3-turbo': 'Most accurate: slowest' };
const LANGS = [['en', 'English'], ['auto', 'Hindi + English (auto)'], ['hi', 'Hindi'], ['translate', 'Translate everything to English']];
const BRIDGE = 'ws://127.0.0.1:8765/';

const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const icon = name => `<svg class="i"><use href="#i-${name}"/></svg>`;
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

// A short message at the bottom. `action` adds a button, e.g. { label: 'Undo', fn }.
let toastTimer;
function toast(msg, action) {
  $('toastText').textContent = msg;
  const a = $('toastAct'); a.hidden = !action;
  if (action) { a.textContent = action.label; a.onclick = () => { $('toast').hidden = true; action.fn(); }; }
  $('toast').hidden = false; clearTimeout(toastTimer);
  toastTimer = setTimeout(() => $('toast').hidden = true, action ? 6000 : 3000);
}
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
// `html` is only ever text written in this file, never anything from a transcript.
function dlg({ title, text = '', html = '', ok = 'OK', cancel = 'Cancel', danger = false, input = null }) {
  const d = $('dlg'), inp = $('dlgInput');
  if (d.open) return Promise.resolve(null);
  $('dlgTitle').textContent = title;
  if (html) $('dlgText').innerHTML = html; else $('dlgText').textContent = text;
  $('dlgText').hidden = !text && !html;
  inp.hidden = input === null; inp.value = input ?? '';
  $('dlgOk').textContent = ok; $('dlgOk').className = 'btn ' + (danger ? 'danger' : 'primary');
  $('dlgCancel').textContent = cancel; $('dlgCancel').hidden = !cancel;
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

// Switch between the screens. The status bar shows the open screen's word count.
const VIEW_NAMES = { home: 'Home', live: 'Recorder', import: 'Import a file', trash: 'Trash', monitor: 'Monitor', logs: 'Logs' };
let current = 'home';
const statsText = {};

function showView(id) {
  current = id;
  closeMenu();
  for (const v of document.querySelectorAll('main > .view')) v.hidden = v.id !== id;
  for (const b of document.querySelectorAll('.nav[data-view]')) b.classList.toggle('sel', b.dataset.view === id);
  if (id !== 'viewer') { viewing = null; renderFiles(); }
  if (id === 'home') renderHome();
  if (id === 'trash') loadTrash();
  if (id === 'monitor') loadMonitor();
  if (id === 'logs') loadLogs();
  setWinTitle(); showStats();
}
function setWinTitle() {
  $('winTitle').textContent = 'Meeting Companion - ' + (current === 'viewer' && doc ? doc.title : VIEW_NAMES[current]);
}
function setStats(view, text) { statsText[view] = text; if (current === view) showStats(); }
function showStats() { $('sbStats').textContent = statsText[current] || ''; }

document.querySelectorAll('.nav[data-view]').forEach(b => b.onclick = () => showView(b.dataset.view));
document.addEventListener('click', e => { const g = e.target.closest('[data-go]'); if (g) showView(g.dataset.go); });

// =====================================================================
// 2. Themes
// Each theme only changes colours, borders and fonts (see app.css).
// =====================================================================

const THEMES = [['tape', 'Tape deck'], ['w95', 'Windows 95'], ['w11', 'Windows 11'], ['paper', 'Paper']];
const MODES = [['light', 'Light'], ['dark', 'Dark'], ['auto', 'Follow Windows']];
const darkQuery = matchMedia('(prefers-color-scheme: dark)');

function applyTheme() {
  const t = pref('theme') || 'tape', m = pref('mode') || 'auto';
  document.documentElement.dataset.theme = THEMES.some(x => x[0] === t) ? t : 'tape';
  document.documentElement.dataset.mode = m === 'auto' ? (darkQuery.matches ? 'dark' : 'light') : m;
}
function setTheme(t) { pref('theme', t); applyTheme(); }
function setMode(m) { pref('mode', m); applyTheme(); }
darkQuery.addEventListener('change', applyTheme);

// =====================================================================
// 3. Menus
// A menu is a list of items: { label, icon, act, sub, checked, danger, disabled } or '-' for a line.
// =====================================================================

function menuEl(items) {
  const m = document.createElement('div');
  m.className = 'menu'; m.setAttribute('role', 'menu');
  for (const it of items) {
    if (it === '-') { m.append(document.createElement('hr')); continue; }
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'mi' + (it.danger ? ' danger' : ''); b.disabled = !!it.disabled;
    b.setAttribute('role', 'menuitem');
    b.innerHTML = `<span class="ic">${it.checked ? icon('check') : it.icon ? icon(it.icon) : ''}</span><span></span>` +
      (it.sub ? `<span class="key">${icon('chev')}</span>` : '');
    b.children[1].textContent = it.label;
    if (it.sub) {
      const wrap = document.createElement('div'); wrap.className = 'mi-wrap';
      const sub = menuEl(it.sub); sub.classList.add('sub');
      b.onclick = e => { e.stopPropagation(); wrap.classList.add('show'); sub.querySelector('.mi:not(:disabled)')?.focus(); };
      wrap.append(b, sub); m.append(wrap);
    } else {
      b.onclick = e => { e.stopPropagation(); closeMenu(); if (it.act) it.act(); };
      m.append(b);
    }
  }
  return m;
}

// Show a menu at (x, y). With alignRight, x is where the menu's right edge goes.
function openMenu(items, x, y, alignRight = false) {
  closeMenu();
  const m = menuEl(items); m.id = 'menu';
  $('menu').replaceWith(m);
  const r = m.getBoundingClientRect();
  if (alignRight) x -= r.width;
  x = Math.max(4, Math.min(x, innerWidth - r.width - 4));
  y = Math.max(4, Math.min(y, innerHeight - r.height - 4));
  m.style.left = x + 'px'; m.style.top = y + 'px';
  if (x + r.width * 2 > innerWidth) m.querySelectorAll('.sub').forEach(s => s.classList.add('flip'));
  m.querySelector('.mi:not(:disabled)')?.focus({ preventScroll: true });
}
function closeMenu() {
  const m = $('menu');
  if (m && !m.hidden) { m.hidden = true; m.innerHTML = ''; }
  document.querySelectorAll('.menubar .open').forEach(b => b.classList.remove('open'));
}
const menuOpen = () => !$('menu').hidden;
function openMenuAt(el, items, alignRight = false) {
  const r = el.getBoundingClientRect();
  openMenu(items, alignRight ? r.right : r.left, r.bottom + 2, alignRight);
}

document.addEventListener('click', closeMenu);
window.addEventListener('blur', closeMenu);
window.addEventListener('resize', closeMenu);
document.addEventListener('keydown', e => {
  if (!menuOpen()) return;
  const all = [...$('menu').querySelectorAll('.mi:not(:disabled)')].filter(b => b.offsetParent);
  const i = all.indexOf(document.activeElement);
  if (e.key === 'Escape') { closeMenu(); e.preventDefault(); }
  else if (e.key === 'ArrowDown') { all[(i + 1) % all.length]?.focus(); e.preventDefault(); }
  else if (e.key === 'ArrowUp') { all[(i - 1 + all.length) % all.length]?.focus(); e.preventDefault(); }
  else if (e.key === 'ArrowRight' && document.activeElement.parentElement.classList.contains('mi-wrap')) { document.activeElement.click(); e.preventDefault(); }
  else if (e.key === 'ArrowLeft') {
    const wrap = document.activeElement.closest('.sub')?.parentElement;
    if (wrap) { wrap.classList.remove('show'); wrap.firstElementChild.focus(); e.preventDefault(); }
  }
});

// ---- the menu bar ----

const MENUS = {
  file: () => [
    { label: 'New recording', icon: 'mic', act: () => showView('live') },
    { label: 'Import a file…', icon: 'upload', act: () => showView('import') },
    '-',
    { label: 'Export as Markdown', icon: 'download', disabled: current !== 'viewer', act: () => shareAction('dl-md', viewing) },
    { label: 'Export as text', icon: 'download', disabled: current !== 'viewer', act: () => shareAction('dl-txt', viewing) },
    '-',
    { label: 'Stop the Audio Bridge', icon: 'power', disabled: recording() || !bridgeUp, act: quitBridge },
  ],
  view: () => [
    { label: 'Home', icon: 'home', act: () => showView('home') },
    { label: 'Recorder', icon: 'mic', act: () => showView('live') },
    { label: 'Trash', icon: 'trash', act: () => showView('trash') },
    '-',
    { label: 'Theme', icon: 'palette', sub: THEMES.map(([id, name]) => ({ label: name, checked: document.documentElement.dataset.theme === id, act: () => setTheme(id) })) },
    { label: 'Light or dark', sub: MODES.map(([id, name]) => ({ label: name, checked: (pref('mode') || 'auto') === id, act: () => setMode(id) })) },
  ],
  tools: () => [
    { label: 'Monitor', icon: 'monitor', act: () => showView('monitor') },
    { label: 'Logs', icon: 'logs', act: () => showView('logs') },
    '-',
    { label: 'Start the Audio Bridge', icon: 'power', disabled: bridgeUp, act: startBridge },
  ],
  help: () => [
    { label: 'How to use', icon: 'help', act: showHelp },
    { label: 'About Meeting Companion', act: showAbout },
  ],
};

function openBarMenu(b) {
  openMenuAt(b, MENUS[b.dataset.menu]());
  b.classList.add('open');
}
document.querySelectorAll('.menubar [data-menu]').forEach(b => {
  b.onclick = e => { e.stopPropagation(); b.classList.contains('open') ? closeMenu() : openBarMenu(b); };
  // like a desktop app: once one menu is open, pointing at another opens that one
  b.onmouseenter = () => { if (document.querySelector('.menubar .open') && !b.classList.contains('open')) openBarMenu(b); };
});

function showHelp() {
  dlg({ title: 'How to use Meeting Companion', cancel: '', html: `
    <p><b>Record a meeting:</b> press <b>New recording</b>, choose <i>Laptop audio</i> (everything this laptop plays) or
      <i>Share a tab</i>, then <b>Start recording</b>. Click Stop twice to finish.</p>
    <p><b>During the meeting:</b> the star adds a bookmark; type a note and press Enter to add it to the transcript.
      The microphone button turns your own voice on or off (off when people in your room are already in the meeting).</p>
    <p><b>Your transcripts:</b> right-click one (or use its ⋯ button) to rename, move, share or delete it.
      Drag it onto a folder, or onto Trash. Click a sentence to hear that moment.</p>
    <p><b>Problems?</b> The status bar at the bottom shows whether the app and the Audio Bridge are running.
      Tools → Logs shows what went wrong.</p>` });
}
function showAbout() {
  dlg({ title: 'Meeting Companion', cancel: '', html: `
    <p>Version ${VERSION}</p>
    <p>Turns meetings into text on this laptop with an offline speech model (faster-whisper).
      Recordings, transcripts and logs never leave this computer.</p>` });
}

// =====================================================================
// 4. Transcript format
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
const metaOf = d => [(d.head[0] || '').replace(/^Meeting transcript - /, ''), (d.head[1] || '').replace(/ \| /g, ' · ')].filter(Boolean).join('  ·  ');

// =====================================================================
// 5. Status
// =====================================================================

let srvUp = null, bridgeUp = false, laptopMem = null;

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
function startBridge() { launchBridge(); setTimeout(health, 3000); }
async function quitBridge() {
  const r = await bridgeCmd('quit');
  toast(r && r.ok ? 'Audio Bridge stopped' : (r && r.error) || 'Could not stop the Audio Bridge');
  setTimeout(health, 800);
}
$('brStart').onclick = startBridge;
$('brQuit').onclick = quitBridge;

async function health() {
  const up = await loadFiles();
  if (up && !models.length) loadConfig().catch(() => {});
  if (up && phase === 'idle' && !events) openEvents();          // a recording started in another tab
  if (up) getJSON('/api/trash').then(t => $('trashCount').textContent = t.length ? t.length : '').catch(() => {});
  if (up) getJSON('/api/monitor').then(showMemory).catch(() => {});
  if (!recording()) {
    const b = await bridgeCmd('stats', 1500);
    bridgeUp = !!b;
    if (b && b.memory) laptopMem = b.memory;
    setLed('br', b ? 'ok' : 'off', b ? 'Audio Bridge running' : 'Audio Bridge off · starts when you record');
    if (phase === 'idle') sourceHint(!!b);
  }
  if (current === 'home') renderHome();
}

function showMemory(m) {
  const app = m.memory != null ? 'App ' + size(m.memory) : '';
  const lap = laptopMem ? `Laptop ${(laptopMem.used / 1e9).toFixed(1)} / ${(laptopMem.total / 1e9).toFixed(1)} GB` : '';
  $('sbMem').textContent = [app, lap].filter(Boolean).join(' · ');
}

// =====================================================================
// 6. Library
// =====================================================================

let files = [], folders = [], filesKey = '', viewing = null, searchHits = [], dragName = null;
const openFolders = new Set(JSON.parse(pref('open-folders') || '[]'));
const canShareFiles = (() => { try { return !!(navigator.canShare && navigator.canShare({ files: [new File(['x'], 'x.md', { type: 'text/markdown' })] })); } catch (e) { return false; } })();

async function loadFiles() {
  let data;
  try { data = await getJSON('/api/transcripts'); }
  catch (e) { srvUp = false; setLed('srv', 'bad', 'App offline · open Docker Desktop'); return false; }
  srvUp = true; setLed('srv', 'ok', 'App running');
  const key = JSON.stringify(data);
  if (key !== filesKey) {
    files = data.files; folders = data.folders; filesKey = key; renderFiles();
    if (viewing) fillFolderSelect();
    if (current === 'home') renderHome();
  }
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

// One transcript in a list. Right-click it, or use its ⋯ button, for everything you can do with it.
function fileRow(f, withDay = false) {
  const d = f.started ? new Date(f.started) : null;
  const time = d ? (withDay ? dayLabel(d) + ', ' : '') + d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' }) : '';
  const meta = f.active ? '<span class="live-tag">Recording now</span>' : esc([time, plural(f.lines, 'line')].filter(Boolean).join(' · '));
  return `<div class="file${viewing === f.name ? ' sel' : ''}" role="button" tabindex="0" data-name="${esc(f.name)}" draggable="${!f.active}">
    <span class="fx"><span class="ft">${esc(f.title || 'Untitled meeting')}</span><span class="fm">${meta}</span></span>
    ${f.active ? '' : `<button class="ibtn more" title="More actions" aria-label="More actions">${icon('more')}</button>`}</div>`;
}

function renderFiles() {
  const q = $('filter').value.trim().toLowerCase();
  let html = '';
  if (q) {
    const byTitle = files.filter(f => f.title.toLowerCase().includes(q));
    html += `<div class="group">Titles</div>` + (byTitle.map(f => fileRow(f)).join('') || '<p class="files-empty">No titles match.</p>');
    if (q.length >= 2) {
      html += `<div class="group">Found in text</div>`;
      html += searchHits.map(h => `<div class="file" role="button" tabindex="0" data-name="${esc(h.name)}" data-time="${esc(h.time)}"><span class="fx">
        <span class="ft">${esc(h.title || 'Untitled meeting')}</span>
        <span class="fm">${esc(h.time)} · ${highlight(h.text.replace(/^>> NOTE: /, 'Note: ').replace(/^>> BOOKMARK:? ?/, '★ '), q)}</span></span></div>`).join('') || '<p class="files-empty">No text matches.</p>';
    }
    $('files').innerHTML = html; return;
  }
  html += `<div class="group">Folders <button class="ibtn" id="newFolder" title="New folder" aria-label="New folder">${icon('folder-plus')}</button></div>`;
  for (const name of folders) {
    const inside = files.filter(f => f.folder === name), open = openFolders.has(name);
    html += `<div class="folder" data-folder="${esc(name)}" tabindex="0"><span class="caret">${open ? '▾' : '▸'}</span>${icon('folder')}
      <span class="fx">${esc(name)}</span><span class="n">${inside.length}</span>
      <button class="ibtn more" title="Folder actions" aria-label="Folder actions">${icon('more')}</button></div>`;
    if (open) html += `<div class="folder-files">${inside.map(f => fileRow(f)).join('') || '<p class="files-empty">Drag transcripts here.</p>'}</div>`;
  }
  if (!folders.length) html += '<p class="files-empty">Create a folder, then drag transcripts into it.</p>';
  const loose = files.filter(f => !f.folder);
  html += `<div class="group" data-folder="">Recent</div>`;
  let last = '';
  for (const f of loose) {
    const g = f.started ? dayLabel(new Date(f.started)) : 'Other';
    if (g !== last) { html += `<div class="subgroup">${esc(g)}</div>`; last = g; }
    html += fileRow(f);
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

// ---- what you can do with a transcript or a folder (used by menus, buttons and drag and drop) ----

const enc = encodeURIComponent;

function fileMenu(name) {
  const f = files.find(x => x.name === name);
  if (!f) return [];
  if (f.active) return [{ label: 'Open the recorder', icon: 'mic', act: () => showView('live') }];
  return [
    { label: 'Open', icon: 'file', act: () => openFile(name) },
    { label: 'Play audio', icon: 'play', disabled: !f.audio, act: async () => { await openFile(name); audio.play().catch(() => {}); } },
    '-',
    { label: 'Rename…', icon: 'rename', act: () => renameFile(name) },
    { label: 'Move to folder', icon: 'folder', sub: [
      { label: 'No folder (Recent)', checked: !f.folder, act: () => moveFile(name, '') },
      ...folders.map(n => ({ label: n, checked: f.folder === n, act: () => moveFile(name, n) })),
      '-',
      { label: 'New folder…', icon: 'folder-plus', act: () => newFolder(name) },
    ] },
    { label: 'Share and export', icon: 'share', sub: shareItems(name) },
    '-',
    { label: 'Move to Trash', icon: 'trash', danger: true, act: () => trashFile(name) },
  ];
}

function folderMenu(n) {
  return [
    { label: openFolders.has(n) ? 'Close' : 'Open', icon: 'folder', act: () => toggleFolder(n) },
    { label: 'Rename…', icon: 'rename', act: () => renameFolder(n) },
    '-',
    { label: 'Delete folder', icon: 'trash', danger: true, act: () => deleteFolder(n) },
  ];
}

function shareItems(name) {
  const a = act => () => shareAction(act, name);
  return [
    { label: 'Copy text', icon: 'copy', act: a('copy') },
    { label: 'Copy as Markdown', icon: 'copy', act: a('copy-md') },
    { label: 'Download Markdown (.md)', icon: 'download', act: a('dl-md') },
    { label: 'Download text (.txt)', icon: 'download', act: a('dl-txt') },
    '-',
    { label: 'Open in Obsidian', act: a('obsidian') },
    { label: 'Copy for Notion', act: a('notion') },
    { label: 'Copy for an AI summary', act: a('ai') },
    ...(canShareFiles ? [{ label: 'Share with another app…', icon: 'share', act: a('share') }] : []),
  ];
}

// The open transcript, or read it from the server.
async function transcriptData(name) {
  if (doc && doc.name === name) return doc;
  const raw = await (await api('/api/transcripts/' + enc(name))).text();
  const f = files.find(x => x.name === name) || {};
  return { name, title: f.title || 'Untitled meeting', raw, ...parseTranscript(raw, name) };
}

const AI_PROMPT = 'Summarize this meeting transcript: key points, decisions, action items with owners, and open questions.\n\n';

async function shareAction(act, name) {
  if (!name) return;
  let d;
  try { d = await transcriptData(name); } catch (e) { return toast('Could not read it: ' + e.message); }
  const md = () => toMarkdown(d.title, metaOf(d), d.lines), base = name.replace(/\.txt$/, '');
  if (act === 'copy') copyText(plainText(d.lines));
  else if (act === 'copy-md') copyText(md(), 'Copied as Markdown');
  else if (act === 'dl-md') downloadBlob(md(), base + '.md', 'text/markdown');
  else if (act === 'dl-txt') downloadBlob(d.raw, name);
  else if (act === 'obsidian') {
    // Obsidian creates a new note from the clipboard (the transcript is too long for a link).
    if (await copyText(md(), 'Opening Obsidian…')) location.href = 'obsidian://new?name=' + enc(d.title) + '&clipboard=true';
  }
  else if (act === 'notion') { if (await copyText(md(), 'Copied. Paste it into a Notion page with Ctrl+V.')) window.open('https://www.notion.so/', '_blank', 'noopener'); }
  else if (act === 'ai') copyText(AI_PROMPT + md(), 'Copied with a summary request. Paste it into your AI chat.');
  else if (act === 'share') {
    try { await navigator.share({ title: d.title, files: [new File([md()], base + '.md', { type: 'text/markdown' })] }); } catch (er) {}
  }
}

async function renameFile(name) {
  const f = files.find(x => x.name === name); if (!f) return;
  const t = await dlg({ title: 'Rename transcript', text: 'English letters, numbers, spaces and dashes.', input: f.title, ok: 'Rename' });
  if (t === null) return;
  try {
    const r = await (await api('/api/transcripts/' + enc(name), { method: 'PATCH', json: { title: t } })).json();
    await loadFiles();
    if (viewing === name) await openFile(r.name);
    toast('Renamed');
  } catch (e) { toast('Could not rename: ' + e.message); }
}

async function moveFile(name, folder) {
  try {
    await api('/api/transcripts/' + enc(name), { method: 'PATCH', json: { folder } });
    if (folder) { openFolders.add(folder); pref('open-folders', JSON.stringify([...openFolders])); }
    await loadFiles(); if (viewing === name) fillFolderSelect();
    toast(folder ? `Moved to ${folder}` : 'Moved to Recent');
  } catch (e) { toast(e.message); }
}

// Trash keeps it for 10 days, so no "are you sure?": the message offers Undo instead.
async function trashFile(name) {
  const f = files.find(x => x.name === name);
  try { await api('/api/transcripts/' + enc(name), { method: 'DELETE' }); }
  catch (e) { return toast('Could not delete: ' + e.message); }
  if (viewing === name) { audio.pause(); doc = null; showView('home'); }
  await loadFiles(); health();
  toast(`Moved “${f ? f.title || 'Untitled meeting' : name}” to Trash`, { label: 'Undo', fn: async () => {
    try { await api(`/api/trash/${enc(name)}/restore`, { method: 'POST' }); await loadFiles(); health(); toast('Restored'); }
    catch (e) { toast(e.message); }
  } });
}

async function newFolder(moveName) {
  const name = await dlg({ title: 'New folder', input: '', ok: 'Create' });
  if (!name) return;
  try {
    const r = await (await api('/api/folders', { method: 'POST', json: { name } })).json();
    const created = r.name || name;
    openFolders.add(created); pref('open-folders', JSON.stringify([...openFolders]));
    await loadFiles();
    if (moveName) await moveFile(moveName, created);
  } catch (e) { toast(e.message); }
}

function toggleFolder(n) {
  openFolders.has(n) ? openFolders.delete(n) : openFolders.add(n);
  pref('open-folders', JSON.stringify([...openFolders])); renderFiles();
}
async function renameFolder(old) {
  const name = await dlg({ title: 'Rename folder', input: old, ok: 'Rename' });
  if (!name) return;
  try { await api('/api/folders/' + enc(old), { method: 'PATCH', json: { name } }); await loadFiles(); } catch (e) { toast(e.message); }
}
async function deleteFolder(n) {
  const ok = await dlg({ title: `Delete the folder “${n}”?`, text: 'Only the folder is removed. Its transcripts move back to Recent.', ok: 'Delete folder', danger: true });
  if (ok) { await api('/api/folders/' + enc(n), { method: 'DELETE' }).catch(e => toast(e.message)); await loadFiles(); }
}

// ---- clicks, right-clicks and keys on transcripts and folders (sidebar and Home) ----

function openFromRow(row) {
  const f = files.find(x => x.name === row.dataset.name);
  if (f && f.active) showView('live'); else openFile(row.dataset.name, row.dataset.time);
}

document.addEventListener('click', async e => {
  const t = e.target;
  if (t.closest('#newFolder')) return newFolder();
  const more = t.closest('.more');
  if (more) {
    e.stopPropagation();
    const row = more.closest('[data-name], [data-folder]');
    return openMenuAt(more, row.dataset.name ? fileMenu(row.dataset.name) : folderMenu(row.dataset.folder), true);
  }
  const folder = t.closest('.folder');
  if (folder) return toggleFolder(folder.dataset.folder);
  const row = t.closest('.file[data-name]');
  if (row) openFromRow(row);
});

document.addEventListener('contextmenu', e => {
  const row = e.target.closest('.file[data-name], .folder[data-folder]');
  if (!row) return;                       // elsewhere the browser's own menu (e.g. copy) still works
  e.preventDefault();
  const items = row.dataset.name ? fileMenu(row.dataset.name) : folderMenu(row.dataset.folder);
  if (items.length) openMenu(items, e.clientX, e.clientY);
});

document.addEventListener('keydown', e => {
  const row = e.target.closest && e.target.closest('.file[data-name], .folder[data-folder]');
  if (!row || e.target !== row) return;
  if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); row.dataset.name ? openFromRow(row) : toggleFolder(row.dataset.folder); }
  else if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) {
    e.preventDefault();
    openMenuAt(row, row.dataset.name ? fileMenu(row.dataset.name) : folderMenu(row.dataset.folder));
  }
  else if (e.key === 'Delete' && row.dataset.name) trashFile(row.dataset.name);
});

// Drag a transcript onto a folder, onto "Recent" (out of its folder), or onto Trash.
document.addEventListener('dragstart', e => { const b = e.target.closest && e.target.closest('.file[data-name]'); dragName = b && b.dataset.name; });
const dropTarget = e => dragName && e.target.closest && e.target.closest('.side [data-folder], #navTrash');
document.addEventListener('dragover', e => {
  const target = dropTarget(e);
  document.querySelectorAll('.drop-target').forEach(x => x !== target && x !== $('drop') && x.classList.remove('drop-target'));
  if (target) { e.preventDefault(); target.classList.add('drop-target'); }
});
document.addEventListener('drop', async e => {
  const target = dropTarget(e), name = dragName;
  document.querySelectorAll('.side .drop-target').forEach(x => x.classList.remove('drop-target'));
  dragName = null;
  if (!target || !name) return;
  e.preventDefault();
  if (target.id === 'navTrash') trashFile(name);
  else if ((files.find(f => f.name === name) || {}).folder !== target.dataset.folder) moveFile(name, target.dataset.folder);
});
document.addEventListener('dragend', () => { dragName = null; document.querySelectorAll('.side .drop-target').forEach(x => x.classList.remove('drop-target')); });

// =====================================================================
// 7. Home
// The first screen, and where you land when nothing else is going on.
// =====================================================================

function renderHome() {
  const h = new Date().getHours();
  $('hello').textContent = h < 5 ? 'Working late' : h < 12 ? 'Good morning' : h < 17 ? 'Good afternoon' : 'Good evening';
  const busy = recording() || phase === 'finishing';
  $('homeLive').hidden = !busy;
  if (busy) $('homeLiveText').textContent = phase === 'finishing' ? 'Saving the last recording…' : 'Recording now · ' + duration((Date.now() - startedAt) / 1000);
  const m = models.find(x => x.id === $('model').value);
  const checks = [
    srvUp ? ['ok', 'The app is running', 'Docker Desktop is on.'] : ['bad', 'The app is offline', 'Open Docker Desktop and wait until it says it’s running.'],
    bridgeUp ? ['ok', 'The Audio Bridge is running', 'Ready to record laptop audio.'] : ['', 'The Audio Bridge is off', 'It starts by itself when you record laptop audio.'],
    !m ? ['', 'Speech model', 'Waiting for the app…']
      : m.downloaded ? ['ok', `${LABEL[m.id]} model downloaded`, 'Works offline.'] : ['', `${LABEL[m.id]} model not downloaded yet`, `Downloads once (${size(m.bytes)}) the first time you record.`],
  ];
  $('homeChecks').innerHTML = checks.map(([s, t, d]) => `<li><span class="led" data-s="${s}"></span><div>${esc(t)}<small>${esc(d)}</small></div></li>`).join('');
  const recent = files.filter(f => !f.active).slice(0, 6);
  $('homeRecent').innerHTML = recent.map(f => fileRow(f, true)).join('') || '<p class="files-empty">Your recordings will appear here.</p>';
}

// =====================================================================
// 8. Viewer
// =====================================================================

let doc = null;   // the open transcript: { name, title, raw, head, lines, start, hasAudio }

async function openFile(name, jumpTo) {
  if (editing() && !await leaveEdit()) return;
  let raw;
  try { raw = await (await api('/api/transcripts/' + enc(name))).text(); }
  catch (e) { toast('Could not open it: ' + e.message); loadFiles(); return; }
  if (!files.some(x => x.name === name)) await loadFiles();      // e.g. a transcript saved a moment ago
  const f = files.find(x => x.name === name) || { title: name, audio: false };
  doc = { name, title: f.title || 'Untitled meeting', raw, hasAudio: f.audio, ...parseTranscript(raw, name) };
  viewing = name;
  showView('viewer'); viewing = name; renderFiles();
  $('vTitle').textContent = doc.title;
  $('vMeta').textContent = metaOf(doc);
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

function docSeconds() {
  return isFinite(audio.duration) && audio.duration > 0 ? audio.duration : (doc.lines.length ? doc.lines[doc.lines.length - 1].sec : 0);
}
const updateViewStats = () => { if (doc) setStats('viewer', stats(doc.lines, docSeconds())); };

function fillFolderSelect() {
  const f = files.find(x => x.name === viewing);
  $('vFolder').innerHTML = '<option value="">No folder</option>' + folders.map(n => `<option>${esc(n)}</option>`).join('');
  $('vFolder').value = f ? f.folder : '';
}
$('vFolder').onchange = () => moveFile(viewing, $('vFolder').value);
$('vRename').onclick = () => renameFile(viewing);
$('vDelete').onclick = () => trashFile(viewing);
$('vShare').onclick = e => { e.stopPropagation(); openMenuAt($('vShare'), shareItems(viewing), true); };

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
  try { await api('/api/transcripts/' + enc(viewing), { method: 'PUT', json: { text: $('vEditor').value } }); }
  catch (e) { return toast('Could not save: ' + e.message); }
  setEditing(false); await openFile(viewing); toast('Saved. The first version is kept as a backup.');
};

// =====================================================================
// 9. Player
// =====================================================================

const audio = $('audio');
let spans = [], nowSpan = null;
const SPEEDS = [1, 1.25, 1.5, 2, 0.75];

function loadAudio() {
  $('player').hidden = !doc.hasAudio;
  audio.pause();
  if (doc.hasAudio) { audio.src = '/api/transcripts/' + enc(doc.name) + '/audio'; audio.load(); }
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
  if (!doc) return;
  const total = docSeconds(), cur = audio.currentTime || 0;
  $('pCur').textContent = duration(cur); $('pDur').textContent = duration(total);
  $('pFill').style.width = total ? Math.min(100, 100 * cur / total) + '%' : '0';
  $('playBtn').querySelector('use').setAttribute('href', audio.paused ? '#i-play' : '#i-pause');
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
// 10. Recorder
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
let audioWs = null, ctx = null, display = null, micStream = null, micSource = null, shareNode = null, sendBuf = [], sendLen = 0;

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
  if (current === 'home') renderHome();
}
function modelHint() {
  const m = models.find(x => x.id === $('model').value);
  $('modelHint').textContent = !m ? '' : m.downloaded ? 'Downloaded. Works offline.'
    : `Downloads once (${size(m.bytes)}) the first time you use it. That can take several minutes.`;
}

function sourceHint(up) {
  const v = document.querySelector('input[name=source]:checked').value;
  $('sourceHint').textContent = v === 'share'
    ? 'You’ll pick a browser tab and tick “Also share tab audio”. Keep this page open while recording.'
    : 'Records everything this laptop plays (Meet, Teams, Zoom, YouTube).' +
      (up === false ? ' The Audio Bridge is off; it starts when you press Start recording.' : ' You can close this page while it records.');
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
  $('brQuit').hidden = live || !bridgeUp;
  updateLiveStats();
  if (current === 'home') renderHome();
}

function updateLiveStats() {
  setStats('live', phase === 'idle' ? '' : stats(liveLines, phase === 'recording' ? (Date.now() - startedAt) / 1000 : (liveLines.length ? liveLines[liveLines.length - 1].sec : 0)));
}

function showPending() {
  let el = $('pendingLine');
  const show = (phase === 'recording' && pending > 0) || phase === 'finishing';
  if (!show) { if (el) el.remove(); return; }
  if (!el) { el = document.createElement('p'); el.id = 'pendingLine'; el.className = 'pending'; }
  $('tx').append(el);   // always last
  el.textContent = phase === 'finishing'
    ? (pending > 1 ? `Transcribing the last part: ${plural(pending, 'chunk')} left (about ${Math.ceil(pending * 12 / 60)} min)…` : 'Transcribing the last part…')
    : 'Transcribing…';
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
  setMicButton(false);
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
  else if (m.type === 'backlog') {
    pending = m.n; updateListen(); showPending();
    if (phase === 'finishing') setStep('save', 'active', pending > 1 ? `Transcribing what’s left (${plural(pending, 'chunk')}), then saving…` : 'Transcribing the last part, then saving…', 'indet');
  }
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
  // started on this page: keep what start() already showed (device, mic); otherwise set up from scratch
  const ours = sess && sess.id === s.id;
  const fresh = phase === 'idle' && !ours;
  sess = s; source = s.source;
  if (fresh) {
    resetSession(); sess = s; $('tx').innerHTML = '';
    $('title').value = s.title.replace(/_/g, ' ');
    setStep('audio', 'done', source === 'bridge' ? 'Laptop audio (Audio Bridge)' : 'Shared tab');
    if (source === 'bridge') bridgeCmd('ping', 1500).then(b => b && setMicButton(b.mic));
  }
  if (phase === 'idle') showView('live');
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
    bridgeUp = true;
    const r = await bridgeCmd(`start?session=${enc(s.id)}&mic=${$('mic').checked ? 1 : 0}`, 15000);
    if (!r || !r.ok) return abort('The Audio Bridge could not start recording: ' + ((r && r.error) || 'no answer'), true);
    setStep('audio', 'done', 'Laptop audio: ' + deviceLabel(r.device) + (r.mic_name ? ' + mic: ' + r.mic_name : ''));
    if ($('mic').checked && !r.mic_name) notice('No microphone could be used, so only the laptop’s sound is recorded. (A Bluetooth headset’s mic is skipped on purpose: it would mute your headphones.)', 'warn');
    setMicButton(!!r.mic_name);
  } else {
    try { await startShareAudio(s.id); }
    catch (e) { return abort('Could not start audio capture: ' + e.message, true); }
    setStep('audio', 'done', 'Shared tab' + (micStream ? ' + your mic' : ''));
    setMicButton(!!micStream);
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

// ---- your microphone, on or off during the recording ----
// Off when others in the same room are already in the meeting: their voices would be recorded twice.

function setMicButton(on) {
  const b = $('micBtn');
  b.setAttribute('aria-pressed', on ? 'true' : 'false');
  b.title = on ? 'Your microphone is on. Click to stop recording your voice.' : 'Your microphone is off. Click to record your voice too.';
  b.setAttribute('aria-label', on ? 'Turn microphone off' : 'Turn microphone on');
}

$('micBtn').onclick = async () => {
  if (phase !== 'recording') return;
  const on = $('micBtn').getAttribute('aria-pressed') !== 'true';
  $('micBtn').disabled = true;
  try {
    if (source === 'bridge') {
      const r = await bridgeCmd('mic?on=' + (on ? 1 : 0), 6000);
      if (!r || !r.ok) return toast('Could not switch the microphone');
      setMicButton(r.mic);
      toast(r.mic ? 'Microphone on: ' + r.mic_name : on ? 'No microphone could be used (a Bluetooth headset’s mic is skipped: it would mute your headphones)' : 'Microphone off');
    } else {
      setMicButton(await setShareMic(on));
      toast(micStream ? 'Microphone on' : on ? 'Your microphone isn’t available' : 'Microphone off');
    }
  } finally { $('micBtn').disabled = false; }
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
  setMicButton(d.mic);
  // a device that vanished from the list is gone too, even if Windows hasn't ended its stream yet
  if ((d.lost || (d.device && !d.devices.includes(d.device))) && !lostWarned) {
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
  const r = await bridgeCmd('switch?device=' + enc(name), 8000);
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
  shareNode = node;
  if ($('mic').checked && !await setShareMic(true)) notice('Your microphone isn’t available, so only the meeting audio is recorded.', 'warn');
  const mute = ctx.createGain(); mute.gain.value = 0; node.connect(mute).connect(ctx.destination);
  audioWs = new WebSocket(`ws://${location.host}/ws/audio?session=${enc(sessionId)}`);
  audioWs.binaryType = 'arraybuffer';
  await new Promise((res, rej) => { audioWs.onopen = res; audioWs.onerror = () => rej(new Error('the server refused the audio')); });
  sendBuf = []; sendLen = 0;
  node.port.onmessage = e => { sendBuf.push(e.data); sendLen += e.data.length; if (sendLen >= 1600) flushShareAudio(); };
}

// Opens or fully closes the microphone (closed, the browser releases it). Returns whether it is on.
async function setShareMic(on) {
  if (on && !micStream && ctx && shareNode) {
    try {
      micStream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
      micSource = ctx.createMediaStreamSource(micStream); micSource.connect(shareNode);
    } catch (e) { micStream = micSource = null; }
  } else if (!on && micStream) {
    if (micSource) micSource.disconnect();
    micStream.getTracks().forEach(t => t.stop());
    micStream = micSource = null;
  }
  return !!micStream;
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
  display = micStream = micSource = shareNode = ctx = audioWs = null;
}

// ---- once a second: clock, stats, "no sound" warning ----
setInterval(() => {
  if (phase !== 'recording') return;
  $('clock').textContent = duration((Date.now() - startedAt) / 1000);
  updateLiveStats();
  if (current === 'home') renderHome();
  const quiet = Date.now() - lastSoundAt;
  if (quiet > 20000) {
    quietShown = true;
    notice(`No sound for ${Math.round(quiet / 1000)} seconds. Check that the meeting is playing on this laptop` +
      (source === 'bridge' ? ', or pick another device in the list next to the note box.' : '.'), 'warn');
  } else if (quietShown) { quietShown = false; notice(''); }
}, 1000);

window.addEventListener('beforeunload', e => {
  // Laptop-audio recordings keep going without the page; tab sharing and unsaved edits don't.
  if ((recording() && source === 'share') || (editing() && $('vEditor').value !== doc.raw) || importing()) { e.preventDefault(); e.returnValue = ''; }
});

document.querySelectorAll('input[name=source]').forEach(r => r.onchange = () => sourceHint());
$('model').onchange = () => { modelHint(); if (current === 'home') renderHome(); };

// =====================================================================
// 11. Import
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
$('drop').addEventListener('dragover', e => { if (dragName) return; e.preventDefault(); $('drop').classList.add('drop-target'); });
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
// 12. Trash
// =====================================================================

async function loadTrash() {
  let items = [];
  try { items = await getJSON('/api/trash'); } catch (e) {}
  $('trashCount').textContent = items.length || '';
  $('emptyTrash').disabled = !items.length;
  $('trashList').innerHTML = items.length ? items.map(t => `<div class="row">
      <div class="txt"><b>${esc(t.title || 'Untitled meeting')}</b>
      <small>Deleted ${esc(new Date(t.deleted).toLocaleDateString(undefined, { day: 'numeric', month: 'short' }))} · removed for good in ${plural(t.days_left, 'day')}</small></div>
      <button class="ibtn" data-restore="${esc(t.name)}" title="Restore" aria-label="Restore">${icon('restore')}</button>
      <button class="ibtn danger" data-forever="${esc(t.name)}" title="Delete forever" aria-label="Delete forever">${icon('x')}</button></div>`).join('')
    : '<div class="empty"><p>The trash is empty.</p></div>';
}

$('trashList').onclick = async e => {
  const b = e.target.closest('button'); if (!b) return;
  const r = b.dataset.restore, f = b.dataset.forever;
  try {
    if (r) { await api(`/api/trash/${enc(r)}/restore`, { method: 'POST' }); toast('Restored'); }
    else if (f) {
      if (!await dlg({ title: 'Delete forever?', text: 'The transcript and its audio are removed from this laptop. This can’t be undone.', ok: 'Delete forever', danger: true })) return;
      await api('/api/trash/' + enc(f), { method: 'DELETE' });
    } else return;
  } catch (er) { toast(er.message); }
  loadTrash(); loadFiles();
};
$('emptyTrash').onclick = async () => {
  if (!await dlg({ title: 'Empty the trash?', text: 'Everything in the trash is removed from this laptop, with its audio. This can’t be undone.', ok: 'Empty trash', danger: true })) return;
  await api('/api/trash', { method: 'DELETE' }).catch(e => toast(e.message));
  loadTrash();
};

// =====================================================================
// 13. Monitor and Logs
// Both refresh every few seconds while open.
// =====================================================================

function gauge(part, whole) {
  const p = whole ? Math.min(100, 100 * part / whole) : 0;
  return `<div class="gauge"><i class="${p > 90 ? 'full' : p > 75 ? 'high' : ''}" style="width:${p.toFixed(1)}%"></i></div>`;
}
const card = (label, value, extra = '') => `<div class="card"><small>${label}</small><b>${value}</b>${extra}</div>`;
let diskKey = '';

async function loadMonitor() {
  const [m, s, b] = await Promise.all([getJSON('/api/monitor').catch(() => null), getJSON('/api/storage').catch(() => null),
    recording() ? null : bridgeCmd('stats', 1500)]);
  if (b && b.memory) laptopMem = b.memory;
  if (!m) { $('monitorBody').innerHTML = '<p class="hint">The app is offline. Open Docker Desktop.</p>'; diskKey = ''; return; }
  showMemory(m);
  const cards = [
    card('Meeting Companion memory', m.memory != null ? size(m.memory) : '–', m.memory_limit ? gauge(m.memory, m.memory_limit) + `<small>of ${size(m.memory_limit)} Docker may use</small>` : ''),
    card('Meeting Companion processor', m.cpu == null ? '…' : m.cpu + '%', gauge(m.cpu || 0, 100) + `<small>${m.busy === 'recording' ? 'Recording' : m.busy === 'importing' ? 'Transcribing a file' : 'Idle'}</small>`),
    card('Laptop memory', laptopMem ? `${(laptopMem.used / 1e9).toFixed(1)} GB` : '–',
      laptopMem ? gauge(laptopMem.used, laptopMem.total) + `<small>of ${(laptopMem.total / 1e9).toFixed(1)} GB in use</small>` : '<small>Shown while the Audio Bridge runs</small>'),
    card('Speech model in memory', m.model_loaded ? LABEL[m.model_loaded] || m.model_loaded : 'None', '<small>Loaded when you record or import</small>'),
  ].join('');
  let cardsBox = $('monCards');
  if (!cardsBox) {
    $('monitorBody').innerHTML = '<div class="monitor"><h3>Right now</h3></div><div class="cards" id="monCards"></div><div id="monDisk"></div>';
    cardsBox = $('monCards'); diskKey = '';
  }
  cardsBox.innerHTML = cards;
  // the disk part only changes now and then; redraw it only then, so its buttons stay clickable
  const key = JSON.stringify(s);
  if (s && key !== diskKey) {
    diskKey = key;
    const row = (label, bytes, extra = '') => `<span>${label}</span><span class="num">${size(bytes)}</span><span>${extra}</span>`;
    $('monDisk').innerHTML = `<div class="usage">
      <h3>Disk space: your meetings</h3>
      ${row('Transcripts', s.transcripts)}
      ${row('Meeting audio', s.recordings)}
      ${row('Backups of edited transcripts', s.originals)}
      ${row('Trash', s.trash, s.trash ? '<button class="link" data-go="trash">Open Trash</button>' : '')}
      <h3>Disk space: speech models</h3>
      ${s.models.map(x => row(DESC[x.id] || x.id, x.bytes, x.downloaded ? `<button class="link" data-del-model="${x.id}">Delete</button>` : '<span class="hint">not downloaded</span>')).join('')}
    </div>
    <p class="hint">Deleted models download again the next time you use them. After updating the app, old Docker builds can be
      removed with <code>docker image prune -f</code> in a terminal.</p>`;
  }
}
$('monitorBody').onclick = async e => {
  const id = e.target.dataset.delModel; if (!id) return;
  const m = models.find(x => x.id === id);
  if (!await dlg({ title: `Delete the ${LABEL[id]} model?`, text: `Frees ${size(m ? m.bytes : 0)}. It downloads again the next time you choose it.`, ok: 'Delete model', danger: true })) return;
  try { await api('/api/models/' + id, { method: 'DELETE' }); toast('Model deleted'); } catch (er) { toast(er.message); }
  diskKey = ''; loadMonitor(); loadConfig().catch(() => {});
};

let logRows = [];
async function loadLogs() {
  const [a, b] = await Promise.all([getJSON('/api/logs').catch(() => null), recording() ? null : bridgeCmd('stats', 1500)]);
  const fromBridge = b && b.logs ? b.logs.map(x => ({ ...x, src: 'Audio Bridge' })) : logRows.filter(x => x.src === 'Audio Bridge');
  logRows = [...(a || []).map(x => ({ ...x, src: 'App' })), ...fromBridge]
    .map(x => ({ ...x, d: new Date(x.t) })).sort((p, q) => q.d - p.d);
  const shown = $('logProblems').checked ? logRows.filter(x => x.level !== 'info') : logRows;
  const when = d => d.toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', second: '2-digit' });
  $('logBody').innerHTML = (a ? '' : '<p class="hint">The app is offline, so only Audio Bridge messages are shown.</p>') +
    (shown.length ? `<table class="logtable">${shown.map(x => `<tr class="${esc(x.level)}"><td>${esc(when(x.d))}</td>
      <td class="src">${esc(x.src)}</td><td>${esc(x.msg)}</td></tr>`).join('')}</table>`
      : `<div class="empty"><p>${$('logProblems').checked ? 'No problems logged.' : 'Nothing logged yet.'}</p></div>`);
}
$('logProblems').onchange = loadLogs;
$('logCopy').onclick = () => copyText(logRows.map(x => `${x.t}  ${x.src}  ${x.level}  ${x.msg}`).join('\n'), 'Logs copied');

setInterval(() => {
  if (document.hidden) return;
  if (current === 'monitor') loadMonitor();
  if (current === 'logs') loadLogs();
}, 4000);

// =====================================================================
// 14. Start-up
// =====================================================================

applyTheme();
const savedSource = pref('src');
if (savedSource) { const r = document.querySelector(`input[name=source][value="${savedSource}"]`); if (r) r.checked = true; }
if (pref('lang')) { $('lang').value = pref('lang'); $('impLang').value = pref('lang'); }
$('mic').checked = pref('mic') === '1';
sourceHint();
resetSession(); render();
showView('home');
loadConfig().catch(() => {});
pollImport();
health();
setInterval(() => { if (!document.hidden) health(); }, 6000);
