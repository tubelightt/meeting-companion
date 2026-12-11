const $ = id => document.getElementById(id);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const LABEL = { 'small': 'Fast', 'medium': 'Balanced', 'large-v3-turbo': 'Most accurate' };
const DESC = { 'small': 'Fast: quickest, misses more words', 'medium': 'Balanced (recommended)', 'large-v3-turbo': 'Most accurate: slowest' };
const EMPTY = `<div class="empty"><h3>Ready when you are</h3><p>Choose where the sound comes from, then press <b>Start recording</b>.
  Text appears in chunks every 15 to 25 seconds, and the transcript is saved automatically when you stop.</p></div>`;

let models = [], files = [], filesKey = '', viewing = null;
let phase = 'idle';   // idle → starting → recording → finishing → done
let ws, bridge, ctx, display, micStream, node, source = 'bridge', sessionModel = 'medium';
let sendBuf = [], sendLen = 0, sessionFile = null, modelReady = false, pending = 0, segCount = 0;
let startedAt = 0, lastSoundAt = 0, quietShown = false, armed = false, armTimer;

// ---------- small helpers ----------
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const size = b => b >= 1e9 ? (b / 1e9).toFixed(1) + ' GB' : Math.round(b / 1e6) + ' MB';
const pad = n => String(n).padStart(2, '0');
function duration(ms) { const s = Math.floor(ms / 1000), h = Math.floor(s / 3600); return (h ? h + ':' : '') + pad(Math.floor(s / 60) % 60) + ':' + pad(s % 60); }
function pref(k, v) { try { if (v === undefined) return localStorage.getItem('mc-' + k); localStorage.setItem('mc-' + k, v); } catch (e) {} }
async function api(path, opts) {
  const r = await fetch(path, opts);
  if (!r.ok) { let d = r.statusText; try { d = (await r.json()).detail || d; } catch (e) {} throw new Error(d); }
  return r;
}
let toastTimer;
function toast(msg) { const t = $('toast'); t.textContent = msg; t.hidden = false; clearTimeout(toastTimer); toastTimer = setTimeout(() => t.hidden = true, 2600); }
function notice(msg, kind = 'warn') { const n = $('notice'); n.hidden = !msg; n.textContent = msg || ''; n.className = 'notice ' + kind; }
function copyText(text) { navigator.clipboard.writeText(text).then(() => toast('Copied to clipboard'), () => toast('Could not copy')); }
function download(href, name) { const a = document.createElement('a'); a.href = href; a.download = name; a.click(); }
function linesOf(box) {
  return [...box.querySelectorAll('.seg-line')].map(p => `[${p.firstChild.textContent}] ${p.lastChild.textContent}`).join('\n');
}
function segEl(time, text) {
  const p = document.createElement('p'); p.className = 'seg-line';
  const t = document.createElement('time'); t.textContent = time;
  const s = document.createElement('span'); s.textContent = text;
  p.append(t, s); return p;
}
function dlg({ title, text = '', ok = 'OK', danger = false, input = null }) {
  const d = $('dlg'), inp = $('dlgInput');
  $('dlgTitle').textContent = title; $('dlgText').textContent = text; $('dlgText').hidden = !text;
  inp.hidden = input === null; inp.value = input ?? '';
  $('dlgOk').textContent = ok; $('dlgOk').className = 'btn ' + (danger ? 'danger' : 'primary');
  d.returnValue = ''; d.showModal();
  if (input !== null) { inp.focus(); inp.select(); }
  return new Promise(res => d.addEventListener('close', () =>
    res(d.returnValue === 'ok' ? (input === null ? true : inp.value) : null), { once: true }));
}

// ---------- server + bridge status ----------
function setLed(k, s, text) { $(k + 'Led').dataset.s = s; $(k + 'Text').textContent = text; if (k === 'br') $('brStart').hidden = s !== 'off'; }

async function loadConfig() {
  const c = await (await api('/api/config')).json();
  models = c.models;
  const keep = $('model').value || pref('model');
  $('model').innerHTML = models.map(m => `<option value="${m.id}">${DESC[m.id] || m.id}${m.downloaded ? '' : ' · needs ' + size(m.bytes) + ' download'}</option>`).join('');
  $('model').value = models.some(m => m.id === keep) ? keep : c.default;
  modelHint();
}
function modelHint() {
  const m = models.find(x => x.id === $('model').value);
  $('modelHint').textContent = !m ? '' : m.downloaded ? 'Downloaded. Works offline.'
    : `Downloads once (${size(m.bytes)}) the first time you use it. That can take several minutes.`;
}

async function loadFiles() {
  let list;
  try { list = await (await api('/api/transcripts')).json(); }
  catch (e) { setLed('srv', 'bad', 'Server offline. Open Docker Desktop.'); return false; }
  setLed('srv', 'ok', 'Server running');
  const key = JSON.stringify(list);
  if (key !== filesKey) { files = list; filesKey = key; renderFiles(); }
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

function renderFiles() {
  const q = $('filter').value.trim().toLowerCase();
  const list = files.filter(f => !q || f.title.toLowerCase().includes(q));
  if (!list.length) {
    $('files').innerHTML = `<p class="files-empty">${files.length ? 'No transcripts match.' : 'Transcripts you record will appear here.'}</p>`;
    return;
  }
  let html = '', last = '';
  for (const f of list) {
    const d = f.started ? new Date(f.started) : null, g = d ? dayLabel(d) : 'Other';
    if (g !== last) { html += `<div class="group">${esc(g)}</div>`; last = g; }
    const time = d ? d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' }) : '';
    const meta = f.active ? '<span class="live-tag">Recording now</span>'
      : esc([time, `${f.lines} line${f.lines === 1 ? '' : 's'}`].filter(Boolean).join(' · '));
    html += `<button class="file${viewing === f.name ? ' sel' : ''}" data-name="${esc(f.name)}">
      <span class="ft">${esc(f.title || 'Untitled meeting')}</span><span class="fm">${meta}</span></button>`;
  }
  $('files').innerHTML = html;
}

function connectBridge(path = '', ms = 2500) {
  return new Promise(res => {
    let b;
    try { b = new WebSocket('ws://127.0.0.1:8765' + path); } catch (e) { return res(null); }
    b.binaryType = 'arraybuffer';
    const t = setTimeout(() => { b.onopen = b.onerror = null; b.close(); res(null); }, ms);
    b.onopen = () => { clearTimeout(t); res(b); };
    b.onerror = () => { clearTimeout(t); res(null); };
  });
}
// The browser can't run a .bat file. audio-bridge.bat registers an "mcbridge:" link
// that starts the bridge hidden; the browser asks once before opening it.
function launchBridge() { location.href = 'mcbridge:start'; }

async function health() {
  const up = await loadFiles();
  if (up && !models.length) loadConfig().catch(() => {});
  if (phase === 'starting' || phase === 'recording') {
    if (source === 'bridge') setLed('br', 'ok', 'Audio Bridge streaming');
    return;
  }
  const b = await connectBridge('/ping', 1500);
  if (b) { b.close(); setLed('br', 'ok', 'Audio Bridge running'); }
  else setLed('br', 'off', 'Audio Bridge off. Starts when you record.');
}

// ---------- views ----------
function showRecorder() {
  viewing = null; $('viewer').hidden = true; $('live').hidden = false;
  $('navRec').classList.add('sel'); renderFiles();
}

async function openFile(name) {
  let text;
  try { text = await (await api('/api/transcripts/' + encodeURIComponent(name))).text(); }
  catch (e) { toast('Could not open it: ' + e.message); loadFiles(); return; }
  viewing = name;
  const f = files.find(x => x.name === name) || { title: name };
  const head = [], box = $('vtx');
  box.innerHTML = '';
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^\[(\d\d:\d\d:\d\d)\] (.*)$/);
    if (m) box.append(segEl(m[1], m[2]));
    else if (line.trim() && !box.childElementCount) head.push(line);
  }
  const n = box.childElementCount;
  if (!n) box.innerHTML = '<div class="empty"><p>This transcript has no lines.</p></div>';
  $('vTitle').textContent = f.title || 'Untitled meeting';
  $('vMeta').textContent = [(head[0] || '').replace(/^Meeting transcript - /, ''), `${n} line${n === 1 ? '' : 's'}`,
    (head[1] || '').replace(/ \| /g, ' · ')].filter(Boolean).join('  ·  ');
  $('live').hidden = true; $('viewer').hidden = false;
  $('navRec').classList.remove('sel'); renderFiles();
  $('vtx').parentElement.scrollTop = 0;
}

$('files').onclick = e => {
  const b = e.target.closest('.file'); if (!b) return;
  const f = files.find(x => x.name === b.dataset.name);
  if (f && f.active && f.name === sessionFile) showRecorder(); else openFile(b.dataset.name);
};
$('filter').oninput = renderFiles;
$('navRec').onclick = showRecorder;
$('brStart').onclick = () => { launchBridge(); setTimeout(health, 3000); };

$('vRename').onclick = async () => {
  const f = files.find(x => x.name === viewing);
  const t = await dlg({ title: 'Rename transcript', input: f ? f.title : '', ok: 'Rename' });
  if (t === null) return;
  try {
    const r = await (await api('/api/transcripts/' + encodeURIComponent(viewing), {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title: t }) })).json();
    await loadFiles(); await openFile(r.name); toast('Renamed');
  } catch (e) { toast('Could not rename: ' + e.message); }
};
$('vDelete').onclick = async () => {
  const f = files.find(x => x.name === viewing);
  const ok = await dlg({ title: `Delete “${f ? f.title || 'Untitled meeting' : viewing}”?`,
    text: 'The transcript file is removed from your transcripts folder. This can’t be undone.', ok: 'Delete', danger: true });
  if (!ok) return;
  try { await api('/api/transcripts/' + encodeURIComponent(viewing), { method: 'DELETE' }); }
  catch (e) { toast('Could not delete: ' + e.message); return; }
  await loadFiles(); showRecorder(); toast('Deleted');
};
$('vCopy').onclick = () => copyText(linesOf($('vtx')));
$('vDownload').onclick = () => download('/api/transcripts/' + encodeURIComponent(viewing), viewing);
$('liveCopy').onclick = () => copyText(linesOf($('tx')));
$('liveDl').onclick = () => {
  if (sessionFile && phase === 'done') return download('/api/transcripts/' + encodeURIComponent(sessionFile), sessionFile);
  download(URL.createObjectURL(new Blob([linesOf($('tx'))], { type: 'text/plain' })), 'transcript.txt');
};
$('openSaved').onclick = () => sessionFile && openFile(sessionFile);

// ---------- recording ----------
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
  $('setup').hidden = phase !== 'idle';
  $('steps').hidden = phase === 'idle';
  $('title').readOnly = phase !== 'idle';
  $('clock').hidden = phase === 'idle' || phase === 'starting';
  $('meter').hidden = phase !== 'recording';
  const live = phase === 'starting' || phase === 'recording';
  $('navRec').classList.toggle('live', live);
  $('navRecText').textContent = live ? 'Recording now' : phase === 'finishing' ? 'Saving…' : 'Recorder';
  $('liveTools').hidden = !segCount;
  $('openSaved').hidden = !(phase === 'done' && sessionFile);
  document.title = (live ? '● Recording · ' : '') + 'Meeting Companion';
}

function showPending() {
  let el = $('pendingLine');
  const show = (phase === 'recording' && pending > 0) || phase === 'finishing';
  if (!show) { if (el) el.remove(); return; }
  if (!el) { el = document.createElement('p'); el.id = 'pendingLine'; el.className = 'pending'; $('tx').append(el); }
  el.textContent = phase === 'finishing' ? 'Transcribing the last part…' : 'Transcribing…';
}

function addSegment(time, text) {
  const doc = $('tx').parentElement, atBottom = doc.scrollHeight - doc.scrollTop - doc.clientHeight < 80;
  const empty = $('tx').querySelector('.empty'); if (empty) empty.remove();
  $('tx').insertBefore(segEl(time, text), $('pendingLine'));
  if (++segCount === 1) render();
  if (atBottom) doc.scrollTop = doc.scrollHeight;
}

function updateListen() {
  if (phase !== 'recording') return;
  let t = !modelReady ? 'Recording. Text appears once the model is ready.'
    : pending > 0 ? `Listening · transcribing ${pending} chunk${pending > 1 ? 's' : ''}` : 'Listening';
  if (modelReady && pending >= 4) t += '. This computer is falling behind: choose Fast next time.';
  setStep('listen', 'live', t);
}

function resetSession() {
  segCount = 0; sessionFile = null; modelReady = false; pending = 0; quietShown = false;
  for (const k of ['audio', 'model', 'listen', 'save']) setStep(k, 'wait');
  $('tx').innerHTML = EMPTY; notice('');
}

async function start() {
  source = document.querySelector('input[name=source]:checked').value;
  pref('src', source); pref('lang', $('lang').value); pref('model', $('model').value); pref('mic', $('mic').checked ? '1' : '');
  notice('');
  sessionModel = $('model').value;
  const m = models.find(x => x.id === sessionModel);
  if (!m) { notice('Can’t reach the server. Open Docker Desktop, wait until it says it’s running, then try again.', 'bad'); return; }
  if (!m.downloaded && !await dlg({ title: `Download the ${LABEL[m.id]} model first?`,
      text: `This is a one-time ${size(m.bytes)} download and can take several minutes. Recording starts right away; the text catches up once the download finishes.`,
      ok: 'Download and start' })) return;
  if (source === 'share' && !(navigator.mediaDevices && navigator.mediaDevices.getDisplayMedia)) {
    notice('This browser can’t share tab audio. Use Chrome or Edge, or choose Laptop audio.', 'bad'); return;
  }
  resetSession(); $('tx').innerHTML = '';
  phase = 'starting'; render(); showRecorder();
  setStep('audio', 'active', source === 'bridge' ? 'Connecting to the Audio Bridge…' : 'Pick the meeting tab and tick “Also share tab audio”.');

  try { ctx = new AudioContext({ sampleRate: 16000 }); }
  catch (e) { return abort('The audio engine could not start (' + e.message + '). Use Chrome or Edge.'); }

  if (source === 'bridge') {
    bridge = await connectBridge();
    if (!bridge) {
      setStep('audio', 'active', 'Starting the Audio Bridge… If the browser asks to open it, click Open.');
      launchBridge();
      for (let i = 0; i < 25 && !bridge; i++) { await sleep(800); bridge = await connectBridge(); }
    }
    if (!bridge) return abort('The Audio Bridge didn’t start. Double-click audio-bridge.bat in the meeting-companion folder once (that sets up this button), then try again.');
  } else {
    try {
      display = await navigator.mediaDevices.getDisplayMedia({
        video: true, audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
        systemAudio: 'include', selfBrowserSurface: 'exclude', surfaceSwitching: 'include' });
    } catch (e) { return abort('Sharing was cancelled, so nothing is being recorded.'); }
    if (!display.getAudioTracks().length)
      return abort('No sound was shared. In the share window choose a tab and tick “Also share tab audio”, or switch the source to Laptop audio.');
  }
  try { await setupAudio(); }
  catch (e) { return abort('Could not start audio capture: ' + e.message); }
  setStep('audio', 'done', (source === 'bridge' ? 'Laptop audio' : 'Shared tab') + (micStream ? ' + your mic' : ''));
  openSocket();
}

function abort(msg) { cleanupMedia(); phase = 'idle'; render(); resetSession(); notice(msg, 'bad'); }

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
registerProcessor('cap', Cap);
// plays PCM pushed from the Audio Bridge into the audio graph (so it mixes with the mic)
class Feed extends AudioWorkletProcessor {
  constructor() {
    super(); this.q = []; this.off = 0; this.n = 0; this.primed = false;
    this.port.onmessage = e => {
      this.q.push(e.data); this.n += e.data.length;
      while (this.n > 16000) { const d = this.q.shift(); this.n -= d.length - this.off; this.off = 0; } // cap lag at 1 s
    };
  }
  process(_, outputs) {
    const out = outputs[0][0];
    if (!this.primed) { if (this.n < 3200) return true; this.primed = true; }   // 200 ms jitter buffer
    let i = 0;
    while (i < out.length && this.q.length) {
      const b = this.q[0], k = Math.min(out.length - i, b.length - this.off);
      out.set(b.subarray(this.off, this.off + k), i); i += k; this.off += k; this.n -= k;
      if (this.off >= b.length) { this.q.shift(); this.off = 0; }
    }
    if (i < out.length) this.primed = false;
    return true;
  }
}
registerProcessor('feed', Feed);`;

async function setupAudio() {
  await ctx.resume();
  await ctx.audioWorklet.addModule(URL.createObjectURL(new Blob([WORKLET], { type: 'application/javascript' })));
  node = new AudioWorkletNode(ctx, 'cap');
  if (bridge) {
    const feed = new AudioWorkletNode(ctx, 'feed', { numberOfInputs: 0, outputChannelCount: [1] });
    feed.connect(node);
    bridge.onmessage = e => {
      const pcm = new Int16Array(e.data), f = new Float32Array(pcm.length);
      for (let i = 0; i < pcm.length; i++) f[i] = pcm[i] / 32768;
      feed.port.postMessage(f, [f.buffer]);
    };
    bridge.onclose = e => {
      if (phase !== 'recording') return;
      notice('The Audio Bridge stopped' + (e.reason ? ' (' + e.reason + ')' : '') + '. Everything recorded so far is being saved.', 'bad');
      stop();
    };
  } else {
    ctx.createMediaStreamSource(new MediaStream(display.getAudioTracks())).connect(node);
    display.getTracks().forEach(t => t.onended = () => {
      if (phase !== 'recording') return;
      notice('Sharing ended, so recording stopped. Everything so far is being saved.', 'warn'); stop();
    });
  }
  if ($('mic').checked) {
    try {
      micStream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
      ctx.createMediaStreamSource(micStream).connect(node);
    } catch (e) { notice('Your microphone isn’t available, so only the meeting audio is recorded.', 'warn'); }
  }
  const mute = ctx.createGain(); mute.gain.value = 0; node.connect(mute).connect(ctx.destination);
  node.port.onmessage = e => sendAudio(e.data);
}

function cleanupMedia() {
  if (display) display.getTracks().forEach(t => { t.onended = null; t.stop(); });
  if (bridge) { bridge.onclose = null; bridge.close(); }
  if (micStream) micStream.getTracks().forEach(t => t.stop());
  if (ctx && ctx.state !== 'closed') ctx.close();
  display = bridge = micStream = ctx = node = null;
}

function sendAudio(f32) {
  let s = 0; for (let i = 0; i < f32.length; i++) s += f32[i] * f32[i];
  const rms = Math.sqrt(s / f32.length);
  $('level').style.width = Math.min(100, rms * 400) + '%';
  if (rms > 0.006) lastSoundAt = Date.now();
  sendBuf.push(f32); sendLen += f32.length;
  if (sendLen >= 1600) flushAudio();      // ~100 ms
}

function flushAudio() {
  if (!sendLen || !ws || ws.readyState !== 1) return;
  const pcm = new Int16Array(sendLen); let o = 0;
  for (const b of sendBuf) for (let i = 0; i < b.length; i++) pcm[o++] = Math.max(-1, Math.min(1, b[i])) * 32767;
  ws.send(pcm.buffer); sendBuf = []; sendLen = 0;
}

function openSocket() {
  sendBuf = []; sendLen = 0;
  const langSel = $('lang').value;
  const params = new URLSearchParams({
    model: sessionModel,
    lang: langSel === 'translate' ? 'auto' : langSel,
    task: langSel === 'translate' ? 'translate' : 'transcribe',
    title: $('title').value,
    tz: String(-new Date().getTimezoneOffset())
  });
  ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws?${params}`);
  ws.binaryType = 'arraybuffer';
  ws.onmessage = e => onServer(JSON.parse(e.data));
  ws.onclose = () => {
    if (phase === 'recording') {
      cleanupMedia(); phase = 'done';
      setStep('listen', 'error', 'Lost connection to the server');
      notice('Lost the connection to the server, so recording stopped. Lines that appeared are in the saved transcript. Check that Docker Desktop is running.', 'bad');
    } else if (phase === 'finishing') {
      phase = 'done'; setStep('save', 'error', 'The connection closed before saving finished.');
    } else return;
    render(); showPending(); loadFiles();
  };
  phase = 'recording'; startedAt = lastSoundAt = Date.now();
  setStep('model', 'active', 'Connecting to the server…', 'indet');
  setStep('listen', 'live', 'Recording. Text appears once the model is ready.');
  render();
}

function onServer(m) {
  const name = LABEL[sessionModel] || sessionModel, info = models.find(x => x.id === sessionModel);
  if (m.type === 'file') { sessionFile = m.file; loadFiles(); }
  else if (m.type === 'status') {
    if (m.state === 'downloading')
      setStep('model', 'active', `Downloading the ${name} model: ${m.pct}%${info ? ' of ' + size(info.bytes) : ''}. Keep this tab open.`, m.pct);
    else if (m.state === 'loading') setStep('model', 'active', `Loading the ${name} model…`, 'indet');
    else if (m.state === 'ready') {
      modelReady = true;
      if (info && !info.downloaded) { info.downloaded = true; loadConfig().catch(() => {}); }
      setStep('model', 'done', name + ' model ready'); updateListen();
    }
    else if (m.state === 'finishing')
      setStep('save', 'active', modelReady ? 'Transcribing the last part, then saving…' : 'Will finish once the model is ready…', 'indet');
  }
  else if (m.type === 'backlog') { pending = m.n; updateListen(); showPending(); }
  else if (m.type === 'segment') addSegment(m.time, m.text);
  else if (m.type === 'error') notice(m.msg, 'warn');
  else if (m.type === 'fatal') {
    setStep('model', 'error', m.msg);
    notice(m.msg + '. Recording stopped. Check your internet connection if the model was downloading.', 'bad');
    stop();
  }
  else if (m.type === 'done') {
    phase = 'done'; pending = 0; sessionFile = m.file;
    setStep('save', m.file ? 'done' : 'error', m.file ? `${segCount} line${segCount === 1 ? '' : 's'} saved to your library` : 'Nothing was said, so nothing was saved.');
    render(); showPending(); loadFiles(); ws.close();
  }
}

function stop() {
  if (phase !== 'recording') return;
  armed = false; clearTimeout(armTimer);
  cleanupMedia();
  if (ws && ws.readyState === 1) {
    flushAudio(); ws.send('stop');
    phase = 'finishing';
    setStep('listen', 'done', 'Recorded ' + duration(Date.now() - startedAt));
    setStep('save', 'active', 'Transcribing the last part, then saving…', 'indet');
  } else {
    if (ws) ws.close();
    phase = 'done';
  }
  render(); showPending();
}

$('recBtn').onclick = () => {
  if (phase === 'idle') return start();
  if (phase === 'done') { phase = 'idle'; resetSession(); $('title').value = ''; render(); showRecorder(); return; }
  if (phase !== 'recording') return;
  // two clicks to stop, so a stray click can't end a meeting recording
  if (armed) return stop();
  armed = true; render();
  clearTimeout(armTimer); armTimer = setTimeout(() => { armed = false; render(); }, 3000);
};

setInterval(() => {
  if (phase !== 'recording') return;
  $('clock').textContent = duration(Date.now() - startedAt);
  const quiet = Date.now() - lastSoundAt;
  if (quiet > 20000) {
    quietShown = true;
    notice(`No sound for ${Math.round(quiet / 1000)} seconds. Check that the meeting is playing on this laptop` +
      (source === 'bridge' ? '. If you plugged in headphones after pressing Start, stop and start again.' : '.'), 'warn');
  } else if (quietShown) { quietShown = false; notice(''); }
}, 500);

window.addEventListener('beforeunload', e => {
  if (['starting', 'recording', 'finishing'].includes(phase)) { e.preventDefault(); e.returnValue = ''; }
});

// ---------- settings ----------
function sourceHint() {
  const v = document.querySelector('input[name=source]:checked').value;
  $('sourceHint').textContent = v === 'bridge'
    ? 'Records everything this laptop plays (Meet, Teams, Zoom, YouTube). No screen sharing needed.'
    : 'You’ll pick a browser tab. Tick “Also share tab audio” in the share window.';
}
document.querySelectorAll('input[name=source]').forEach(r => r.onchange = sourceHint);
$('model').onchange = modelHint;

const savedSource = pref('src');
if (savedSource) { const r = document.querySelector(`input[name=source][value="${savedSource}"]`); if (r) r.checked = true; }
if (pref('lang')) $('lang').value = pref('lang');
$('mic').checked = pref('mic') === '1';
sourceHint();
resetSession(); render();
loadConfig().catch(() => {});
health();
setInterval(() => { if (!document.hidden) health(); }, 6000);
