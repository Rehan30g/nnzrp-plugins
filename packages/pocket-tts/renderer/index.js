// Pocket TTS Voice — renderer entry
//
// A pure HTTP client for a Pocket TTS server (https://github.com/kyutai-labs/
// pocket-tts) that the user runs themselves (`pip install pocket-tts` then
// `pocket-tts serve`, default http://localhost:8000). This plugin NEVER spawns
// or manages that server. If /health is unreachable it says so.
//
// What this build does:
//  1. Voice-clone LIBRARY: upload .wav files in the Voice settings tab; they
//     are stored in the plugin's own data dir via host.assets and offered as
//     per-character voice options.
//  2. Near-realtime playback: the message is split into sentence chunks and
//     synthesised in a pipeline (fetch chunk n+1 while chunk n plays), so the
//     first audio starts almost immediately instead of after the whole clip.
//  3. Voice actually switches per character. The Pocket TTS /tts endpoint takes
//     `voice_url` (a built-in name, or an http(s)://|hf:// URL) OR a `voice_wav`
//     file part — NOT a `voice` field, and NOT a local filesystem path. A
//     built-in / URL voice goes in `voice_url`; an uploaded clone is sent as the
//     `voice_wav` multipart file. The two are mutually exclusive.
//  4. Stop control: a plugin-owned floating "Stop voice" button that appears
//     only while audio is playing / being synthesised, plus the per-message
//     button doubles as stop while that same message is playing.
//  5. Replay cache: the synthesised chunk Blobs for a message are kept in a
//     small in-memory cache, so replaying a message is instant (no re-synth)
//     as long as voice / read-mode / chunk-mode / text are unchanged.
//
// Host API version targeted: 1.0

const PLUGIN_KEY = 'com.nnzrp.pocket-tts';
// Plugin id before the rename from "Conversation Voice". `pluginDataOf()` still
// reads per-character values stored under this key so an existing character's
// voice choice survives the rename (plugin settings + uploaded clones do not
// migrate automatically — re-do those in the Voice tab).
const LEGACY_PLUGIN_KEY = 'com.nnzrp.voice';
const MAX_TTS_CHARS = 4000;      // hard cap across the whole message
const MAX_CHUNK_CHARS = 280;     // soft cap per synthesised chunk
const MAX_CLONE_BYTES = 12 * 1024 * 1024;

// Replay cache bounds (in-memory, per session).
const CACHE_MAX_ENTRIES = 12;
const CACHE_MAX_BYTES = 48 * 1024 * 1024;

// The 26 built-in voice names shipped by Pocket TTS
// (pocket_tts/utils/utils.py -> _ORIGINS_OF_PREDEFINED_VOICES). These are the
// only strings the /tts endpoint accepts in `voice_url` without an http/hf URL.
const BUILTIN_VOICES = [
  'alba', 'jean', 'anna', 'vera', 'cosette', 'marius',
  'javert', 'fantine', 'charles', 'paul', 'eponine', 'azelma',
  'george', 'mary', 'jane', 'michael', 'eve',
  'bill_boerst', 'peter_yearsley', 'stuart_bell', 'caro_davy',
  'giovanni', 'lola', 'juergen', 'rafael', 'estelle'
];

const DEFAULTS = {
  serverUrl: 'http://127.0.0.1:8000',
  autoplay: true,
  readMode: 'full',      // 'full' | 'dialogue'
  stopOnNew: true,
  streamChunks: true,    // split into sentences and pipeline synth/playback
  speakWhileStreaming: true, // start reading each sentence while the reply is still streaming in
  defaultVoice: 'alba'
};

let host = null;
let cfg = { ...DEFAULTS };

// Clone library: [{ slug, name, size }]. `slug` -> file `<slug>.wav` in the
// plugin data dir; `name` is the user-facing label.
let clones = [];

// Re-registerable so newly uploaded clones show up in the character dropdown.
let charFieldDisposer = null;

// Logged once if a legacy `voiceClonePath` value can't be used any more.
let legacyPathWarned = false;

// Playback engine state (module-scoped: one ChatView, one active playback).
let playEpoch = 0;
let activeAbort = null;
let currentAudio = null;
let currentUrl = null;
// Resolver of the currently-awaited playBlob() promise. stopAudio() calls it so
// the consumer's `await playBlob(...)` unblocks instead of hanging forever
// (pausing an <audio> never fires `onended`) — the wedge that made ALL audio go
// silent after a single stop until the plugin reloaded.
let resolveCurrentPlay = null;
// Id of the message whose audio is playing right now (null when idle) — lets the
// per-message button act as a stop toggle for its own message.
let currentMessageId = null;

// ----- shared utterance queue + its single consumer -----
// Both speak() (whole message at once) and the streaming path (sentences fed in
// over time as `assistant-message-chunk` fires) push onto this ONE queue; the
// consumer drains it in order, 1-deep prefetching the next synth while the
// current blob plays, exactly like the old speak() pipeline. Items are
// { text, voiceDesc, turnId, epoch, bag } or { finalize:fn, epoch }. `epoch` is
// the playEpoch value captured at enqueue time — a stale item (epoch changed by
// stopAudio()/a newer turn) is skipped. `bag`, if set, collects the synthesised
// Blob so a fully-completed run can be written to the replay cache.
let utterQueue = [];
let consumerRunning = false;

// ----- speak-while-streaming per-turn state -----
// `streamTurnId` bumps once per assistant turn. `streamGateEvaluated` flips true
// the first chunk of a turn (after we've decided whether the streaming path
// applies at all). `streamActive` means we ARE reading this turn live.
// `streamSpokenLen` is how many chars of the extracted full text we've already
// turned into queued sentences. `streamBlobs` collects them for the replay
// cache. `streamAbandoned` / `streamStoppedByUser` mark a turn that must not be
// cached and must not fall back to a whole-message speak() on completion.
let streamTurnId = 0;
let streamGateEvaluated = false;
let streamActive = false;
let streamAbandoned = false;
let streamStoppedByUser = false;
let streamTurnEnded = false;
let streamSpokenLen = 0;
let streamVoiceDesc = null;
let streamBlobs = [];
let streamEpoch = 0;

// Plugin-owned "Stop voice" button. It replaces the old composer button,
// which chatView renders exactly once (no live refresh), so it could never be
// shown/hidden per playback state. Built lazily; parked as the FIRST child of
// the floating chat composer (`.chat-input-container`) while visible so it
// stacks just above the textarea and rides the composer's own bottom offset +
// safe-area inset; detached when idle; removed in deactivate().
let stopBtnEl = null;
let stopBtnStyleEl = null;

// Replay cache: msgId -> { sig, blobs: Blob[], bytes }. Insertion-ordered Map,
// oldest evicted first. Purely in-memory; cleared on chat-closed / deactivate.
const audioCache = new Map();

const disposers = [];

// ---------------------------------------------------------------- config i/o

function normalizeCfg(raw) {
  const out = { ...DEFAULTS, ...(raw || {}) };
  if (typeof out.serverUrl !== 'string' || !out.serverUrl.trim()) out.serverUrl = DEFAULTS.serverUrl;
  out.serverUrl = out.serverUrl.trim().replace(/\/+$/, '');
  out.autoplay = out.autoplay !== false;
  out.stopOnNew = out.stopOnNew !== false;
  out.streamChunks = out.streamChunks !== false;
  out.speakWhileStreaming = out.speakWhileStreaming !== false;
  out.readMode = out.readMode === 'dialogue' ? 'dialogue' : 'full';
  if (typeof out.defaultVoice !== 'string' || !out.defaultVoice.trim()) out.defaultVoice = DEFAULTS.defaultVoice;
  return out;
}

async function loadConfig() {
  const raw = {};
  for (const key of Object.keys(DEFAULTS)) {
    try {
      const v = await host.storage.get(key);
      if (v !== undefined && v !== null) raw[key] = v;
    } catch (e) {
      host.log('failed to read config', key, e);
    }
  }
  return normalizeCfg(raw);
}

async function setCfg(key, value) {
  cfg[key] = value;
  try {
    await host.storage.set(key, value);
  } catch (e) {
    host.log('failed to save config', key, e);
  }
}

// ---------------------------------------------------------------- clone library

function slugify(name) {
  return String(name || '')
    .toLowerCase()
    .replace(/\.[a-z0-9]+$/, '')       // drop extension
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40) || 'clone';
}

async function loadClones() {
  let stored = [];
  try {
    const v = await host.storage.get('clones');
    if (Array.isArray(v)) stored = v;
  } catch (e) {
    host.log('failed to read clone list', e);
  }
  // Reconcile against what is actually on disk.
  let files = [];
  try {
    files = await host.assets.list();
  } catch (e) {
    host.log('failed to list assets', e);
  }
  const onDisk = new Set((files || []).map((f) => f.name));
  clones = stored.filter((c) => c && c.slug && onDisk.has(c.slug + '.wav'));
  // Surface any orphan .wav that has no metadata entry.
  for (const f of files || []) {
    if (!/\.wav$/i.test(f.name)) continue;
    const slug = f.name.replace(/\.wav$/i, '');
    if (!clones.some((c) => c.slug === slug)) clones.push({ slug, name: slug, size: f.size || 0 });
  }
  return clones;
}

async function saveClones() {
  try {
    await host.storage.set('clones', clones.map((c) => ({ slug: c.slug, name: c.name, size: c.size })));
  } catch (e) {
    host.log('failed to save clone list', e);
  }
}

async function addClone(file) {
  if (!file) return;
  if (file.size > MAX_CLONE_BYTES) {
    host.ui.toast.error('File too large (max ' + Math.round(MAX_CLONE_BYTES / 1048576) + ' MB).');
    return;
  }
  let slug = slugify(file.name);
  const taken = new Set(clones.map((c) => c.slug));
  if (taken.has(slug)) {
    let n = 2;
    while (taken.has(slug + '-' + n)) n++;
    slug = slug + '-' + n;
  }
  let buf;
  try {
    buf = await file.arrayBuffer();
  } catch (e) {
    host.ui.toast.error('Failed to read the file.');
    return;
  }
  try {
    await host.assets.write(slug + '.wav', buf);
  } catch (e) {
    host.log('asset write failed', e);
    host.ui.toast.error('Failed to save the file to the plugin directory.');
    return;
  }
  clones.push({ slug, name: file.name.replace(/\.[a-z0-9]+$/i, '') || slug, size: file.size });
  await saveClones();
  registerCharFields();
  host.ui.toast.success('Voice clone added: ' + slug + '.wav');
}

async function removeClone(slug) {
  try {
    await host.assets.delete(slug + '.wav');
  } catch (e) {
    host.log('asset delete failed', e);
  }
  clones = clones.filter((c) => c.slug !== slug);
  await saveClones();
  registerCharFields();
}

// ---------------------------------------------------------------- floating stop button

const STOP_BTN_CLASS = 'cv-inline-stop';

// Build the button once (and its scoped stylesheet). It is NOT positioned
// itself — `showStopButton()` parks it inside `.chat-input-container` as the
// first child, so plain flow layout floats it just above the textarea and it
// tracks the composer's height / bottom offset / safe-area inset for free.
function ensureStopButton() {
  if (stopBtnEl) return stopBtnEl;

  stopBtnStyleEl = document.createElement('style');
  stopBtnStyleEl.textContent =
    '.' + STOP_BTN_CLASS + '{position:static;margin:0 auto 8px;align-self:center;' +
    'pointer-events:auto;display:inline-flex;align-items:center;gap:0.4rem;' +
    'padding:0.5rem 0.9rem;background:var(--accent-rose-soft);color:var(--accent-rose);' +
    'border:1px solid var(--accent-rose-border);border-radius:var(--radius-md);' +
    'font:inherit;font-weight:600;cursor:pointer;box-shadow:var(--shadow-popover);}' +
    '.' + STOP_BTN_CLASS + '[hidden]{display:none;}';
  document.head.appendChild(stopBtnStyleEl);

  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = STOP_BTN_CLASS + ' plugin-scope';
  btn.title = 'Stop voice';
  btn.setAttribute('aria-label', 'Stop voice');
  btn.innerHTML = STOP_SVG + '<span>Stop voice</span>';
  btn.addEventListener('click', () => stopAudio(true));
  btn.hidden = true;

  stopBtnEl = btn;
  return btn;
}

// Re-anchor every call: the composer element is re-created per chat and its
// height/offset changes with the textarea rows, the toolbar row and the mobile
// safe-area inset. If `.chat-input-container` isn't mounted (not on the chat
// view) there's nothing to sit above, so stay hidden.
function showStopButton() {
  const btn = ensureStopButton();
  const composer = document.querySelector('.chat-input-container');
  if (!composer) { btn.hidden = true; return; }
  if (composer.firstChild !== btn) composer.insertBefore(btn, composer.firstChild);
  btn.hidden = false;
}

function hideStopButton() {
  if (stopBtnEl) {
    stopBtnEl.hidden = true;
    try { stopBtnEl.remove(); } catch (e) { /* ignore */ }
  }
}

// Single choke point for "a playback/synth run for the current epoch is over":
// clears the playing-message id and hides the floating stop button. Called by
// stopAudio() and by every normal/failed completion tail in speak().
function endPlayback() {
  currentMessageId = null;
  hideStopButton();
}

// ---------------------------------------------------------------- audio

// `userInitiated` = the floating stop button or a per-message stop toggle (as
// opposed to stopOnNew firing at the start of the next speak()/turn). A user
// stop also freezes the current streaming turn: no more sentences get queued
// for it and its completion must not fall back to a whole-message speak().
function stopAudio(userInitiated) {
  playEpoch++;                       // invalidate any in-flight chunk pipeline
  utterQueue = [];                   // drop everything still queued for the old epoch
  streamActive = false;
  streamBlobs = [];
  if (userInitiated) streamStoppedByUser = true;
  endPlayback();                     // clear currentMessageId + hide stop button
  if (activeAbort) {
    try { activeAbort.abort(); } catch (e) { /* ignore */ }
    activeAbort = null;
  }
  if (currentAudio) {
    try { currentAudio.pause(); } catch (e) { /* ignore */ }
    try { currentAudio.currentTime = 0; } catch (e) { /* ignore */ }
    currentAudio.onended = null;
    currentAudio.onerror = null;
    currentAudio = null;
  }
  // Unblock the consumer's `await playBlob(...)`: pausing the element never
  // fires `onended`, so a left-hanging promise kept `consumerRunning` true
  // forever and every later utterance (autoplay or the manual button) sat in
  // the queue unplayed until reload. The resolver IS that playBlob's `done`,
  // so calling it also revokes the object URL and clears currentAudio/currentUrl.
  if (resolveCurrentPlay) {
    const r = resolveCurrentPlay;
    try { r(); } catch (e) { /* ignore */ }
  }
  if (currentUrl) {
    try { URL.revokeObjectURL(currentUrl); } catch (e) { /* ignore */ }
    currentUrl = null;
  }
}

// ---------------------------------------------------------------- text prep

function stripMarkdown(text) {
  return String(text || '')
    .split(/\r?\n/)
    .filter((line) => line.trim() !== '---')
    .join('\n')
    .replace(/[*_~`#>]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractDialogue(raw) {
  const norm = String(raw || '').replace(/[\u201C\u201D\u201E\u201F]/g, '"');
  const matches = norm.match(/"([^"]+)"/g);
  if (!matches || !matches.length) return '';
  return matches.map((s) => s.slice(1, -1)).join(' ');
}

// Markdown-strip + whitespace-collapse + hard char cap — the 'full' read-mode
// transform, factored out so the streaming path (which only ever runs in 'full'
// mode) can reuse it verbatim on the partial `fullText` it gets each chunk.
function extractFullText(raw) {
  let text = stripMarkdown(String(raw || ''));
  if (text.length > MAX_TTS_CHARS) text = text.slice(0, MAX_TTS_CHARS).trim();
  return text;
}

// Streaming twin of extractFullText WITHOUT the whole-message hard cap: an
// agentic turn stitches many tool rounds into one ever-growing fullText, and
// the 4000-char cap made the reader go permanently silent once the turn text
// grew past it (every further sentence was dropped as "already spoken").
// Per-request safety is preserved anyway — each queued sentence is bounded by
// MAX_CHUNK_CHARS, never by the whole turn's length.
function extractStreamText(raw) {
  return stripMarkdown(String(raw || ''));
}

function extractText(message) {
  let raw = (message && typeof message.content === 'string') ? message.content : '';
  if (!raw) return '';
  if (cfg.readMode === 'dialogue') {
    const dialogue = extractDialogue(raw);
    if (dialogue) raw = dialogue;
  }
  return extractFullText(raw);
}

// Split into sentence-ish chunks. Keeps first audio latency ~= synth time of
// the first sentence instead of the whole message. Very short trailing
// fragments are merged back so we never fire a request for "..." alone.
function splitIntoChunks(text) {
  const parts = String(text || '')
    .split(/(?<=[.!?…])\s+|\n+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const chunks = [];
  for (let piece of parts) {
    while (piece.length > MAX_CHUNK_CHARS) {
      let cut = piece.lastIndexOf(' ', MAX_CHUNK_CHARS);
      if (cut < MAX_CHUNK_CHARS * 0.5) cut = MAX_CHUNK_CHARS;
      chunks.push(piece.slice(0, cut).trim());
      piece = piece.slice(cut).trim();
    }
    if (!piece) continue;
    const prev = chunks[chunks.length - 1];
    if (prev && (piece.length < 15 || prev.length + piece.length <= MAX_CHUNK_CHARS && piece.length < 40)) {
      chunks[chunks.length - 1] = prev + ' ' + piece;
    } else {
      chunks.push(piece);
    }
  }
  return chunks.length ? chunks : (text ? [String(text)] : []);
}

// ---------------------------------------------------------------- voice resolve

function pluginDataOf(character) {
  const pd = character && character.pluginData;
  if (!pd) return {};
  // Prefer the current id; fall back to the pre-rename id so an existing
  // character's stored voice/mute still applies until it is re-saved.
  return pd[PLUGIN_KEY] || pd[LEGACY_PLUGIN_KEY] || {};
}

function isRemoteVoiceUrl(s) {
  return /^(https?:\/\/|hf:\/\/)/i.test(String(s || ''));
}

// Returns a descriptor the fetch layer knows how to send:
//   { kind: 'builtin', name }  -> voice_url=<name>
//   { kind: 'clone',   slug }  -> voice_wav=<slug>.wav (multipart file)
//   { kind: 'url',     url  }  -> voice_url=<url>            (legacy, http/hf only)
//   { kind: 'default'       }  -> voice_url=<cfg.defaultVoice>
// Precedence: legacy voiceClonePath (URL only) -> voiceId -> plugin defaultVoice.
function resolveVoice(character) {
  const pd = pluginDataOf(character);

  const legacy = typeof pd.voiceClonePath === 'string' ? pd.voiceClonePath.trim() : '';
  if (legacy) {
    if (isRemoteVoiceUrl(legacy)) return { kind: 'url', url: legacy };
    if (!legacyPathWarned) {
      legacyPathWarned = true;
      host.log('legacy voiceClonePath ignored — the /tts endpoint takes no local path, only a built-in name / http(s):// / hf:// URL:', legacy);
    }
    // fall through to voiceId / default
  }

  const v = typeof pd.voiceId === 'string' ? pd.voiceId.trim() : '';
  if (v.startsWith('clone:')) {
    const slug = v.slice(6).trim();
    if (slug && clones.some((c) => c.slug === slug)) return { kind: 'clone', slug };
    host.log('voice clone not found (file missing?), using the default voice:', slug);
    return { kind: 'default' };
  }
  if (v) {
    if (BUILTIN_VOICES.indexOf(v) === -1) {
      host.log('voiceId is not one of the known built-in voices — sent as-is anyway:', v);
    }
    return { kind: 'builtin', name: v };
  }
  return { kind: 'default' };
}

function describeVoice(d) {
  if (!d) return 'default:' + (cfg.defaultVoice || DEFAULTS.defaultVoice);
  if (d.kind === 'clone') return 'clone:' + d.slug + '.wav (voice_wav)';
  if (d.kind === 'url') return 'url:' + d.url + ' (voice_url)';
  if (d.kind === 'builtin') return 'builtin:' + d.name + ' (voice_url)';
  return 'default:' + (cfg.defaultVoice || DEFAULTS.defaultVoice) + ' (voice_url)';
}

// Key ingredient for the replay cache signature — only the identity that
// affects the produced audio, not the descriptor's phrasing.
function voiceDescKey(d) {
  if (!d) return 'default:' + (cfg.defaultVoice || DEFAULTS.defaultVoice);
  if (d.kind === 'clone') return 'clone:' + d.slug;
  if (d.kind === 'url') return 'url:' + d.url;
  if (d.kind === 'builtin') return 'builtin:' + d.name;
  return 'default:' + (cfg.defaultVoice || DEFAULTS.defaultVoice);
}

// Muted only when the per-character "Mute" toggle is explicitly on.
// (Older builds stored an `enabled` flag that a form bug forced to false for
// every edited character - it is deliberately ignored now.)
function voiceEnabledFor(character) {
  return pluginDataOf(character).muted !== true;
}

// chatView snapshots the character once when a chat opens and never refreshes
// it, so a voice change made mid-session would otherwise never take effect.
// Always re-read the latest record before speaking.
async function freshCharacter(character) {
  if (character && character.id && host.data && typeof host.data.getCharacter === 'function') {
    try {
      const f = await host.data.getCharacter(character.id);
      if (f) return f;
    } catch (e) {
      host.log('character refetch failed', e);
    }
  }
  return character;
}

// ---------------------------------------------------------------- replay cache

// Cheap FNV-1a-ish 32-bit rolling hash for the extracted-text part of the key.
function textHash(str) {
  let h = 0x811c9dc5;
  const s = String(str || '');
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = (h + ((h << 1) + (h << 4) + (h << 7) + (h << 8) + (h << 24))) >>> 0;
  }
  return h.toString(36);
}

function cacheSignature(voiceDesc, text) {
  return [
    voiceDescKey(voiceDesc),
    cfg.readMode,
    cfg.streamChunks ? 's1' : 's0',
    String(text.length) + '.' + textHash(text)
  ].join('|');
}

function cacheTotalBytes() {
  let t = 0;
  for (const v of audioCache.values()) t += v.bytes || 0;
  return t;
}

function cacheEvict() {
  while (
    audioCache.size > CACHE_MAX_ENTRIES ||
    (audioCache.size > 1 && cacheTotalBytes() > CACHE_MAX_BYTES)
  ) {
    const oldest = audioCache.keys().next().value;
    if (oldest === undefined) break;
    audioCache.delete(oldest);
  }
}

function cacheGet(msgId, sig) {
  if (!msgId) return null;
  const e = audioCache.get(msgId);
  if (!e || e.sig !== sig) return null;
  audioCache.delete(msgId);
  audioCache.set(msgId, e);            // bump recency
  return e.blobs;
}

function cachePut(msgId, sig, blobs) {
  if (!msgId || !Array.isArray(blobs) || !blobs.length) return;
  if (blobs.some((b) => !b || !b.size)) return;   // never cache a partial/empty result
  const bytes = blobs.reduce((s, b) => s + b.size, 0);
  audioCache.delete(msgId);
  audioCache.set(msgId, { sig, blobs: blobs.slice(), bytes });
  cacheEvict();
}

function clearAudioCache() {
  audioCache.clear();
}

// ---------------------------------------------------------------- speak

// Per-request guard: a single request that never settles (stalled connection,
// wedged server) used to hang the shared consumer on `await blobP` forever —
// every later sentence of the turn then just piled up in the queue unplayed.
// 60s is generous for <=280 chars of speech; a timed-out request is skipped
// (runConsumer's skip-on-error) and reading continues.
const TTS_REQUEST_TIMEOUT_MS = 60000;

function fetchTTS(text, voiceDesc, signal) {
  const fd = new FormData();
  fd.append('text', text);

  const kind = voiceDesc && voiceDesc.kind;
  let prep;
  if (kind === 'clone') {
    // A clone is uploaded as the `voice_wav` file part — the /tts endpoint
    // rejects a filesystem path in `voice_url`, and never both fields at once.
    prep = host.assets.read(voiceDesc.slug + '.wav').then((ab) => {
      fd.append('voice_wav', new Blob([ab], { type: 'audio/wav' }), voiceDesc.slug + '.wav');
    }, () => {
      const err = new Error('voice clone file "' + voiceDesc.slug + '.wav" could not be read in the plugin directory');
      err._noServer = true;
      throw err;
    });
  } else {
    if (kind === 'url') fd.append('voice_url', voiceDesc.url);
    else if (kind === 'builtin') fd.append('voice_url', voiceDesc.name);
    else fd.append('voice_url', cfg.defaultVoice || DEFAULTS.defaultVoice);
    prep = Promise.resolve();
  }

  // Inner controller so BOTH the turn's own abort and the per-request timer
  // can cancel this one fetch without touching any other request.
  const reqCtl = new AbortController();
  const onOuterAbort = () => { try { reqCtl.abort(); } catch (e) { /* ignore */ } };
  if (signal) {
    if (signal.aborted) onOuterAbort();
    else signal.addEventListener('abort', onOuterAbort);
  }
  const timerId = setTimeout(() => onOuterAbort(), TTS_REQUEST_TIMEOUT_MS);
  const cleanup = () => {
    clearTimeout(timerId);
    if (signal) { try { signal.removeEventListener('abort', onOuterAbort); } catch (e) { /* ignore */ } }
  };

  return prep
    .then(() => host.net.fetch(cfg.serverUrl + '/tts', { method: 'POST', body: fd, signal: reqCtl.signal }))
    .then(async (res) => {
      if (!res || !res.ok) {
        let body = '';
        if (res) {
          try { body = (await res.text() || '').trim().slice(0, 300); } catch (e) { /* ignore */ }
        }
        const code = res ? res.status : 'no response';
        const err = new Error('server responded ' + code + (body ? ' — ' + body : ''));
        err._http = true;
        throw err;
      }
      const blob = await res.blob();
      if (!blob || !blob.size) throw new Error('empty audio from server');
      return blob;
    })
    .catch((e) => {
      // The timeout aborts with AbortError too. Only a REAL turn abort (the
      // outer signal) may stay an AbortError — runConsumer treats that as
      // "user stopped, exit now". A timer abort must surface as a plain
      // skippable error instead, or it would kill the whole consumer run.
      if (e && e.name === 'AbortError' && !(signal && signal.aborted)) {
        const err = new Error('TTS server timed out (' + Math.round(TTS_REQUEST_TIMEOUT_MS / 1000) + 's)');
        err._timeout = true;
        throw err;
      }
      throw e;
    })
    .finally(cleanup);
}

function playBlob(blob, myEpoch) {
  return new Promise((resolve) => {
    if (myEpoch !== playEpoch) return resolve();
    showStopButton();                 // playback for this epoch is now live
    const url = URL.createObjectURL(blob);
    const audio = new Audio(url);
    currentAudio = audio;
    currentUrl = url;
    // Belt-and-braces against a hung <audio>: if neither `ended` nor `error`
    // ever fires (rare decoder/driver stall), the consumer would block on
    // this await forever and the rest of the turn goes silent. A fallback
    // timer sized from the clip's own duration (hard-capped at 10 min)
    // resolves the await anyway.
    let failsafe = null;
    const armFailsafe = () => {
      if (failsafe) return;
      const d = isFinite(audio.duration) ? audio.duration : 30;
      const ms = Math.min(Math.max(d * 2, 10) * 1000, 10 * 60 * 1000);
      failsafe = setTimeout(() => { host.log('playback failsafe: audio never ended, moving on'); done(); }, ms);
    };
    const done = () => {
      if (failsafe) { clearTimeout(failsafe); failsafe = null; }
      if (resolveCurrentPlay === done) resolveCurrentPlay = null;
      try { URL.revokeObjectURL(url); } catch (e) { /* ignore */ }
      if (currentUrl === url) currentUrl = null;
      if (currentAudio === audio) currentAudio = null;
      resolve();
    };
    resolveCurrentPlay = done;
    audio.onloadedmetadata = armFailsafe;
    audio.onended = done;
    audio.onerror = done;
    audio.play().catch((e) => { host.log('audio.play() rejected', e); done(); });
  });
}

async function playSequence(blobs, myEpoch) {
  for (const b of blobs) {
    if (myEpoch !== playEpoch) return;
    await playBlob(b, myEpoch);
  }
}

// ---------------------------------------------------------------- utterance queue

function reportSynthError(e, isFirst) {
  // A burst of failures (server down mid-turn) must not toast-spam: one toast
  // per 8s window at most.
  const now = Date.now();
  if (now - lastSynthErrorToast < 8000) return;
  lastSynthErrorToast = now;
  if (e && e._http) {
    host.ui.toast.error('TTS failed: ' + e.message + '. Make sure Pocket TTS is running.');
  } else if (e && e._noServer) {
    host.ui.toast.error('TTS failed: ' + e.message + '.');
  } else if (isFirst) {
    host.ui.toast.error('TTS failed: the Pocket TTS server at ' + cfg.serverUrl + ' is not reachable. Start it with: pocket-tts serve');
  } else {
    host.ui.toast.error('TTS interrupted: ' + (e && e.message ? e.message : 'network error') + '.');
  }
}

function maybeStartConsumer() {
  if (!consumerRunning && utterQueue.length) runConsumer();
}

let lastSynthErrorToast = 0;

// Append one sentence to synthesise + play. `opts.epoch` pins it to a playback
// run (defaults to the current epoch); `opts.bag`, if given, collects the synth
// Blob for the replay cache.
function enqueueUtterance(text, voiceDesc, turnId, opts) {
  const o = opts || {};
  const t = String(text == null ? '' : text).trim();
  if (!t) return;
  utterQueue.push({
    text: t,
    voiceDesc,
    turnId,
    epoch: (o.epoch != null ? o.epoch : playEpoch),
    bag: o.bag || null,
    finalize: null
  });
  showStopButton();
  maybeStartConsumer();
}

// Append a zero-audio marker: when the consumer reaches it (all prior utterances
// for this epoch have finished playing) it runs `fn`. Used to cache a completed
// run and hide the stop button once the queue truly drains.
function enqueueFinalize(epoch, fn) {
  utterQueue.push({ finalize: fn, epoch: (epoch != null ? epoch : playEpoch) });
  maybeStartConsumer();
}

async function runConsumer() {
  if (consumerRunning) return;
  consumerRunning = true;
  const myEpoch = playEpoch;
  let doneCount = 0;
  let prefetch = null;                 // { item, p } — 1-deep look-ahead synth
  try {
    while (utterQueue.length) {
      if (myEpoch !== playEpoch) return;
      const item = utterQueue.shift();
      if (item.epoch !== playEpoch) { prefetch = null; continue; }

      if (typeof item.finalize === 'function') {
        try { item.finalize(); } catch (e) { host.log('finalize failed', e); }
        prefetch = null;
        continue;
      }

      const signal = activeAbort ? activeAbort.signal : undefined;
      const blobP = (prefetch && prefetch.item === item)
        ? prefetch.p
        : fetchTTS(item.text, item.voiceDesc, signal);
      prefetch = null;

      let blob;
      try {
        blob = await blobP;
      } catch (e) {
        if (e && e.name === 'AbortError') return;
        if (myEpoch !== playEpoch) return;
        host.log('TTS failed — skipping this sentence, moving to the next', e);
        reportSynthError(e, doneCount === 0);
        // Poison the replay bag (a null blob makes cachePut reject the whole
        // entry) so a partially-synthesised run is never cached, then move on.
        if (item.bag) item.bag.push(null);
        // One failed synth must NOT silence the rest of the turn. Agentic
        // turns fire many rapid TTS requests and a single server hiccup used
        // to abandon the whole stream (queue cleared + streamAbandoned stuck
        // true, so every later chunk was swallowed). Skip the lost sentence
        // and keep reading.
        doneCount++;
        continue;
      }
      if (myEpoch !== playEpoch) return;

      // Kick the next real synth BEFORE blocking on playback (near-gapless).
      const nx = utterQueue[0];
      if (nx && typeof nx.finalize !== 'function' && nx.epoch === playEpoch) {
        const p = fetchTTS(nx.text, nx.voiceDesc, activeAbort ? activeAbort.signal : undefined);
        p.catch(() => {});             // don't let an unconsumed reject go unhandled if we bail
        prefetch = { item: nx, p };
      }

      if (item.bag) item.bag.push(blob);
      await playBlob(blob, myEpoch);
      doneCount++;
    }
  } finally {
    consumerRunning = false;
    // More arrived (streaming) while we were finishing the last item.
    if (utterQueue.length && playEpoch === myEpoch) maybeStartConsumer();
  }
}

// ---------------------------------------------------------------- speak

// Whole-message playback: manual replay button, and the autoplay fallback when
// the streaming path did not engage. Splits the message and feeds every chunk
// through the shared queue under one fresh epoch; a trailing finalize marker
// writes the replay cache once they've all synthesised + played.
async function speak(message, character) {
  const text = extractText(message);
  if (!text) return;

  if (cfg.stopOnNew) stopAudio();

  const msgId = (message && message.id != null) ? String(message.id) : '';
  const myEpoch = ++playEpoch;
  utterQueue = [];                     // anything left from a prior epoch is stale
  activeAbort = new AbortController();
  currentMessageId = msgId || null;
  showStopButton();                    // show early — synth may lag before first playBlob

  const voiceDesc = resolveVoice(character);
  if (myEpoch !== playEpoch) return;

  const chunks = cfg.streamChunks ? splitIntoChunks(text) : [text];
  if (!chunks.length) { if (myEpoch === playEpoch) endPlayback(); return; }

  const sig = cacheSignature(voiceDesc, text);

  // ---- cache hit: replay the stored Blobs, no server round-trips ----
  const hit = cacheGet(msgId, sig);
  if (hit && hit.length) {
    host.log('TTS voice ->', describeVoice(voiceDesc), '| cache hit (' + hit.length + ' chunk)');
    try {
      await playSequence(hit, myEpoch);
    } finally {
      if (myEpoch === playEpoch) endPlayback();
    }
    return;
  }

  host.log('TTS voice ->', describeVoice(voiceDesc));

  const bag = [];
  const need = chunks.length;
  for (const c of chunks) enqueueUtterance(c, voiceDesc, myEpoch, { epoch: myEpoch, bag });
  enqueueFinalize(myEpoch, () => {
    if (bag.length === need) cachePut(msgId, sig, bag);
    endPlayback();
  });
}

// ---------------------------------------------------------------- speak while streaming

// There is deliberately NO idle timeout anywhere in the streaming path. The
// old 15s/120s watchdog kept killing the TTS mid-turn whenever a long stretch
// produced no content chunks — slow tool calls, tool-permission prompts
// waiting for the user, long "thinking" pauses (thinking chunks fire no
// content events at all). A turn now ends ONLY through explicit signals:
// `assistant-message-complete`, `assistant-generation-ended` (chatView emits
// it on user abort / hard error — paths that never emit `complete`),
// `user-message-sent` / `assistant-generation-started` (next turn), a user
// stop, `chat-closed`, or deactivate.

function resetStreamTurn() {
  streamTurnId++;
  streamGateEvaluated = false;
  streamActive = false;
  streamAbandoned = false;
  streamStoppedByUser = false;
  streamTurnEnded = false;
  streamSpokenLen = 0;
  streamVoiceDesc = null;
  streamBlobs = [];
  streamEpoch = 0;
}

// Index (exclusive) up to which `s` is made only of finished sentences: the
// char right after the last "terminator + closing quote/paren? + whitespace",
// or the whole length if `s` ends on a terminator with no trailing space.
function lastSafeBoundary(s) {
  let idx = -1;
  const re = /[.!?\u2026]+["'\u2019\)\]]?\s|\n/g;
  let m;
  while ((m = re.exec(s))) idx = re.lastIndex;
  if (/[.!?\u2026]+["'\u2019\)\]]?\s*$/.test(s)) idx = s.length;
  return idx;
}

// From the not-yet-spoken tail, pull the sentences whose end boundary is
// certain, leaving any half-typed final sentence for the next chunk. Returns
// the merged chunk list + how many chars of `pending` they consumed.
function takeCompleteSentences(pending) {
  const cut = lastSafeBoundary(pending);
  if (cut <= 0) return { sentences: [], consumed: 0 };
  return { sentences: splitIntoChunks(pending.slice(0, cut)), consumed: cut };
}

// Fires (throttled ~50ms) from chatView's streaming renderer with the full
// accumulated assistant text so far.
async function onAssistantChunk(payload) {
  const p = payload || {};
  // A new turn is marked ONLY by an explicit signal: `user-message-sent` /
  // `assistant-generation-started` (both fire resetStreamTurn() before the
  // first chunk of every generation entry point), `assistant-message-complete`,
  // `assistant-generation-ended`, `chat-closed`, or a user stop.
  //
  // There used to be an extra "fullText shrank vs streamSpokenLen" guess here
  // that also flipped streamTurnEnded. It MISFIRED mid-turn: on a multi-round
  // tool turn chatView reseeds its live buffer to AgentRunner's re-joined
  // `content` at every round boundary, and that can come back a few chars
  // SHORTER than what we already spoke (joinParts() drops a whitespace-only
  // round, round-1 <think>/prefill re-split, provider-final vs streamed delta
  // diff). The false "new turn" then made the very next chunk call stopAudio()
  // and restart reading the whole reply from the top — the random mid-reply
  // TTS cutout on long, tool-heavy generations.
  if (streamTurnEnded) resetStreamTurn();   // previous turn wrapped up — this chunk starts a new one

  if (!streamGateEvaluated) {
    streamGateEvaluated = true;

    const applies = cfg.autoplay && cfg.speakWhileStreaming && cfg.streamChunks && cfg.readMode !== 'dialogue';
    if (!applies) { streamActive = false; return; }

    const ch = await freshCharacter(p.character || null);
    // A reset, or a very fast `assistant-message-complete` that already took the
    // whole-message path, raced in while we awaited — don't also start streaming.
    if (streamGateEvaluated === false || streamTurnEnded) { streamActive = false; return; }
    if (!voiceEnabledFor(ch)) { streamActive = false; return; }

    if (cfg.stopOnNew) stopAudio();
    streamEpoch = ++playEpoch;
    utterQueue = [];
    activeAbort = new AbortController();
    streamStoppedByUser = false;
    streamAbandoned = false;
    streamSpokenLen = 0;
    streamBlobs = [];
    streamVoiceDesc = resolveVoice(ch);
    currentMessageId = (p.messageId != null) ? String(p.messageId) : null;
    streamActive = true;
    showStopButton();
    host.log('TTS streaming voice ->', describeVoice(streamVoiceDesc));
  }

  if (streamStoppedByUser || streamAbandoned) return;
  if (!streamActive) return;
  if (streamEpoch !== playEpoch) { streamActive = false; return; }

  const full = extractStreamText(p.fullText || '');
  if (full.length <= streamSpokenLen) return;

  const { sentences, consumed } = takeCompleteSentences(full.slice(streamSpokenLen));
  if (!consumed) return;
  for (const s of sentences) {
    enqueueUtterance(s, streamVoiceDesc, streamTurnId, { epoch: streamEpoch, bag: streamBlobs });
  }
  streamSpokenLen += consumed;
}

// ---------------------------------------------------------------- settings UI

const INPUT_STYLE =
  'width:100%;box-sizing:border-box;padding:0.5rem 0.65rem;background:var(--bg-surface);' +
  'color:var(--text-main);border:1px solid var(--border-light);border-radius:var(--radius-md);font:inherit;';

const BTN_STYLE =
  'padding:0.5rem 0.9rem;background:var(--bg-surface);color:var(--accent-primary);' +
  'border:1px solid var(--border-light);border-radius:var(--radius-md);font:inherit;font-weight:600;cursor:pointer;';

const HELP_STYLE = 'font-size:0.78rem;color:var(--text-dim);line-height:1.45;';

function el(tag, opts) {
  const o = opts || {};
  const node = document.createElement(tag);
  const style = o.style;
  const children = o.children;
  delete o.style;
  delete o.children;
  Object.assign(node, o);
  if (style) node.style.cssText = style;
  const list = Array.isArray(children) ? children : (children == null ? [] : [children]);
  for (const c of list) {
    if (c == null || c === false) continue;
    node.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
  }
  return node;
}

function fieldBlock(labelText, control, helpText) {
  const block = el('div', { style: 'display:flex;flex-direction:column;gap:0.3rem;' });
  block.appendChild(el('label', {
    textContent: labelText,
    style: 'font-size:0.85rem;font-weight:600;color:var(--text-main);'
  }));
  block.appendChild(control);
  if (helpText) block.appendChild(el('div', { textContent: helpText, style: HELP_STYLE }));
  return block;
}

function toggleBlock(text, checked, onChange, helpText) {
  const row = el('label', {
    style: 'display:flex;align-items:center;gap:0.55rem;cursor:pointer;font-size:0.9rem;color:var(--text-main);'
  });
  const cb = el('input', { type: 'checkbox', checked: !!checked });
  cb.addEventListener('change', () => onChange(cb.checked));
  row.appendChild(cb);
  row.appendChild(el('span', { textContent: text }));

  const block = el('div', { style: 'display:flex;flex-direction:column;gap:0.3rem;' });
  block.appendChild(row);
  if (helpText) block.appendChild(el('div', { textContent: helpText, style: HELP_STYLE }));
  return block;
}

function cloneListEl() {
  const box = el('div', { style: 'display:flex;flex-direction:column;gap:0.4rem;' });
  if (!clones.length) {
    box.appendChild(el('div', { textContent: 'No voice clones yet.', style: HELP_STYLE }));
    return box;
  }
  for (const c of clones) {
    const row = el('div', {
      style: 'display:flex;align-items:center;gap:0.6rem;padding:0.4rem 0.55rem;border:1px solid var(--border-light);' +
        'border-radius:var(--radius-md);background:var(--bg-surface);'
    });
    row.appendChild(el('span', {
      textContent: c.name + '  (' + c.slug + '.wav)',
      style: 'flex:1;font-size:0.85rem;color:var(--text-main);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;'
    }));
    const del = el('button', { type: 'button', textContent: 'Delete', style: BTN_STYLE + 'color:var(--accent-rose);padding:0.35rem 0.7rem;' });
    del.addEventListener('click', async () => {
      del.disabled = true;
      await removeClone(c.slug);
      const fresh = cloneListEl();
      box.replaceWith(fresh);
    });
    row.appendChild(del);
    box.appendChild(row);
  }
  return box;
}

function renderSettings(container) {
  container.textContent = '';

  const wrap = el('div', {
    style: 'display:flex;flex-direction:column;gap:1.1rem;max-width:560px;padding:0.5rem 0;color:var(--text-main);'
  });

  wrap.appendChild(el('p', {
    textContent:
      'The Pocket TTS server runs separately (pip install pocket-tts, then pocket-tts serve). ' +
      'This plugin is only an HTTP client and never starts the server. See github.com/kyutai-labs/pocket-tts.',
    style: HELP_STYLE + 'margin:0;'
  }));

  // Server URL
  const urlInput = el('input', {
    type: 'text', value: cfg.serverUrl, spellcheck: false, autocapitalize: 'off', style: INPUT_STYLE
  });
  urlInput.addEventListener('change', () => {
    const v = urlInput.value.trim().replace(/\/+$/, '') || DEFAULTS.serverUrl;
    urlInput.value = v;
    setCfg('serverUrl', v);
  });
  wrap.appendChild(fieldBlock('Server URL', urlInput, 'Default: ' + DEFAULTS.serverUrl));

  // Test connection
  const testBtn = el('button', { type: 'button', textContent: 'Test connection', style: BTN_STYLE });
  const testResult = el('span', { style: 'font-size:0.85rem;color:var(--text-dim);' });
  const testRow = el('div', {
    style: 'display:flex;align-items:center;gap:0.6rem;flex-wrap:wrap;', children: [testBtn, testResult]
  });
  testBtn.addEventListener('click', async () => {
    testBtn.disabled = true;
    testResult.style.color = 'var(--text-dim)';
    testResult.textContent = 'Checking...';
    const base = urlInput.value.trim().replace(/\/+$/, '') || DEFAULTS.serverUrl;
    try {
      const r = await host.net.fetch(base + '/health', { method: 'GET' });
      const j = await r.json().catch(() => null);
      if (r.ok && j && j.status === 'healthy') {
        testResult.style.color = 'var(--accent-emerald)';
        testResult.textContent = 'Server is up (healthy).';
      } else {
        testResult.style.color = 'var(--accent-rose)';
        testResult.textContent = 'Server responded but is not healthy (HTTP ' + r.status + ').';
      }
    } catch (e) {
      testResult.style.color = 'var(--accent-rose)';
      testResult.textContent = 'Cannot connect. Start the Pocket TTS server: pocket-tts serve';
    } finally {
      testBtn.disabled = false;
    }
  });
  wrap.appendChild(fieldBlock('Server status', testRow, null));

  // Autoplay
  wrap.appendChild(toggleBlock(
    'Play automatically when a character reply finishes',
    cfg.autoplay,
    (v) => setCfg('autoplay', v),
    'When off, voice only plays via the button on each message.'
  ));

  // Stream chunks (near-realtime)
  wrap.appendChild(toggleBlock(
    'Play sentence by sentence (start sooner)',
    cfg.streamChunks,
    (v) => setCfg('streamChunks', v),
    'The reply is split per sentence and synthesised in order while the previous one plays — ' +
    'the first audio comes out almost instantly instead of waiting for the whole clip. Turn off for one whole file.'
  ));

  // Speak while the reply is still streaming
  wrap.appendChild(toggleBlock(
    'Read while the response is still streaming',
    cfg.speakWhileStreaming,
    (v) => setCfg('speakWhileStreaming', v),
    "Start reading each sentence as soon as it is complete, without waiting for the full reply. " +
    "'Dialogue only' mode still waits for the reply to finish."
  ));

  // Read mode
  const modeSel = el('select', { style: INPUT_STYLE });
  modeSel.appendChild(el('option', { value: 'full', textContent: 'Whole reply text' }));
  modeSel.appendChild(el('option', { value: 'dialogue', textContent: 'Only dialogue inside quotes' }));
  modeSel.value = cfg.readMode;
  modeSel.addEventListener('change', () => setCfg('readMode', modeSel.value === 'dialogue' ? 'dialogue' : 'full'));
  wrap.appendChild(fieldBlock('Read mode', modeSel, 'Dialogue mode falls back to the whole text when there are no quotes.'));

  // Stop on new
  wrap.appendChild(toggleBlock(
    'Stop the currently playing audio when a new reply arrives',
    cfg.stopOnNew,
    (v) => setCfg('stopOnNew', v),
    null
  ));

  // Default voice
  const voiceSel = el('select', { style: INPUT_STYLE });
  for (const v of BUILTIN_VOICES) voiceSel.appendChild(el('option', { value: v, textContent: v }));
  voiceSel.value = BUILTIN_VOICES.indexOf(cfg.defaultVoice) >= 0 ? cfg.defaultVoice : DEFAULTS.defaultVoice;
  voiceSel.addEventListener('change', () => setCfg('defaultVoice', voiceSel.value));
  wrap.appendChild(fieldBlock(
    'Default voice',
    voiceSel,
    'Used when a character has not picked its own voice. ' + BUILTIN_VOICES.length + ' built-in Pocket TTS voices.'
  ));

  // Voice-clone library
  const cloneSection = el('div', { style: 'display:flex;flex-direction:column;gap:0.5rem;border-top:1px solid var(--border-light);padding-top:0.9rem;' });
  cloneSection.appendChild(el('label', {
    textContent: 'Voice clone', style: 'font-size:0.85rem;font-weight:600;color:var(--text-main);'
  }));
  cloneSection.appendChild(el('div', {
    textContent: 'Upload a .wav file (mono, roughly 10-20 seconds). The file is stored in the plugin data directory, ' +
      'then selectable per character in the character form (the "Clone: ..." option) and sent to the server as the voice_wav file part.',
    style: HELP_STYLE
  }));

  const fileInput = el('input', { type: 'file', accept: '.wav,audio/wav,audio/x-wav', style: 'display:none;' });
  const uploadBtn = el('button', { type: 'button', textContent: 'Upload .wav', style: BTN_STYLE });
  uploadBtn.addEventListener('click', () => fileInput.click());
  fileInput.addEventListener('change', async () => {
    const f = fileInput.files && fileInput.files[0];
    fileInput.value = '';
    if (!f) return;
    uploadBtn.disabled = true;
    await addClone(f);
    uploadBtn.disabled = false;
    const fresh = cloneListEl();
    listHolder.replaceWith(fresh);
    listHolder = fresh;
  });
  cloneSection.appendChild(el('div', { style: 'display:flex;gap:0.5rem;align-items:center;', children: [uploadBtn, fileInput] }));

  let listHolder = cloneListEl();
  cloneSection.appendChild(listHolder);
  wrap.appendChild(cloneSection);

  container.appendChild(wrap);
}

// ---------------------------------------------------------------- icons

const SPEAKER_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20" width="20" height="20" fill="currentColor" aria-hidden="true">' +
  '<path d="M4 7.75A1.75 1.75 0 0 1 5.75 6h1.4l3.2-2.82A1 1 0 0 1 12 3.93v12.14a1 1 0 0 1-1.65.76L7.15 14h-1.4A1.75 1.75 0 0 1 4 12.25v-4.5Z"/>' +
  '<path d="M14.02 6.34a1 1 0 0 1 1.41.06 5.5 5.5 0 0 1 0 7.2 1 1 0 1 1-1.47-1.35 3.5 3.5 0 0 0 0-4.5 1 1 0 0 1 .06-1.41Z"/>' +
  '<path d="M16.1 3.9a1 1 0 0 1 1.42.02 9 9 0 0 1 0 12.16 1 1 0 1 1-1.44-1.38 7 7 0 0 0 0-9.4 1 1 0 0 1 .02-1.4Z"/>' +
  '</svg>';

const STOP_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20" width="20" height="20" fill="currentColor" aria-hidden="true">' +
  '<rect x="5" y="5" width="10" height="10" rx="2"/>' +
  '</svg>';

// ---------------------------------------------------------------- char fields

function registerCharFields() {
  if (typeof charFieldDisposer === 'function') {
    try { charFieldDisposer(); } catch (e) { /* ignore */ }
    charFieldDisposer = null;
  }
  const voiceOptions = [{ value: '', label: '(use plugin default)' }]
    .concat(BUILTIN_VOICES.map((v) => ({ value: v, label: v })))
    .concat(clones.map((c) => ({ value: 'clone:' + c.slug, label: 'Clone: ' + c.name })));

  charFieldDisposer = host.ui.registerCharacterFields([
    {
      key: 'voiceId',
      label: 'Voice (Pocket TTS)',
      type: 'select',
      options: voiceOptions,
      help: 'A built-in Pocket TTS voice, or one of the voice clones uploaded in the Voice tab.'
    },
    {
      key: 'muted',
      label: 'Mute voice for this character',
      type: 'toggle',
      default: false,
      help: 'Leave off so this character has a voice. Turn on only when you want a specific character not to be read aloud.'
    }
  ]);
}

// ---------------------------------------------------------------- lifecycle

export async function activate(pluginHost) {
  host = pluginHost;

  if (host.apiVersion !== '1.0') {
    host.log('warning: unknown host apiVersion:', host.apiVersion);
  }

  cfg = await loadConfig();
  await loadClones();

  registerCharFields();

  disposers.push(host.ui.registerSettingsTab({ id: 'voice', label: 'Voice', render: renderSettings }));

  // Per-message button — doubles as a stop toggle while ITS OWN message plays.
  disposers.push(host.ui.registerMessageAction({
    id: 'play',
    icon: SPEAKER_SVG,
    title: 'Play voice',
    visible: (msg) => !!msg && msg.role === 'assistant',
    onClick: async (msg, ctx) => {
      // Doubles as a stop toggle ONLY while this message's run is actually
      // live (synthesising or playing). A stale `currentMessageId` left over
      // from an aborted run must not make the button silently stop instead
      // of playing — hence the runLive guard alongside the id match.
      const runLive = currentAudio != null || consumerRunning || utterQueue.length > 0;
      if (msg && runLive && currentMessageId != null && String(msg.id) === String(currentMessageId)) {
        stopAudio(true);
        return;
      }
      // Explicit replay ignores the per-character mute on purpose.
      const ch = await freshCharacter((ctx && ctx.character) || null);
      await speak(msg, ch);
    }
  }));

  // The global stop control is a plugin-owned button (see ensureStopButton /
  // showStopButton), parked inside `.chat-input-container` only while a
  // playback/synth run is live. chatView renders composer buttons once with no
  // live refresh, so a registerComposerButton toggle could never work here.

  // New user turn: forget the previous turn's streaming state. Don't touch
  // audio here — the previous turn's tail may still be legitimately playing;
  // stopOnNew handling happens on the first chunk that passes the gate.
  disposers.push(host.events.on('user-message-sent', () => {
    resetStreamTurn();
  }));

  // Regenerate/swipe generations never fire `user-message-sent` (chatView only
  // emits it from the send flow), so this new-turn mark is what re-arms the
  // streaming gate after a regenerate — otherwise `streamGateEvaluated` stays
  // true from the previous turn and the stale `streamStoppedByUser`/
  // `streamAbandoned`/`streamSpokenLen` swallow every chunk silently.
  disposers.push(host.events.on('assistant-generation-started', () => {
    resetStreamTurn();
  }));

  // Fired ~50ms-throttled from chatView's streaming renderer. Reads each
  // just-finished sentence aloud without waiting for the whole reply.
  disposers.push(host.events.on('assistant-message-chunk', (payload) => {
    onAssistantChunk(payload).catch((e) => host.log('streaming chunk failed', e));
  }));

  // chatView emits this when a generation dies without a complete event —
  // the user aborted, or the request errored (chatView never emits
  // `assistant-message-complete` on those paths). The event-driven end-of-turn
  // mark that replaces the old idle watchdog: nothing here times out, a
  // streaming turn runs until one of these explicit signals arrives. Whatever
  // is already queued still finishes playing; a partial turn is never cached.
  disposers.push(host.events.on('assistant-generation-ended', () => {
    if (!streamGateEvaluated || streamTurnEnded) return;
    streamActive = false;
    streamAbandoned = true;
    streamBlobs = [];
    if (streamEpoch === playEpoch) enqueueFinalize(streamEpoch, () => endPlayback());
  }));

  disposers.push(host.events.on('assistant-message-complete', async ({ character, message }) => {
    try {
      // ---- streaming path owned (or attempted) this turn ----
      if (streamGateEvaluated && (streamActive || streamAbandoned || streamStoppedByUser)) {
        if (streamActive && !streamAbandoned && !streamStoppedByUser && streamEpoch === playEpoch) {
          const finalFull = extractStreamText((message && message.content) || '');
          const tail = finalFull.slice(streamSpokenLen);
          const tailChunks = tail.trim() ? splitIntoChunks(tail) : [];
          const msgId = (message && message.id != null) ? String(message.id) : '';
          if (msgId) currentMessageId = msgId;   // per-message stop toggle now targets the real record
          const sig = cacheSignature(streamVoiceDesc, finalFull);
          const bag = streamBlobs;
          for (const c of tailChunks) {
            enqueueUtterance(c, streamVoiceDesc, streamTurnId, { epoch: streamEpoch, bag });
          }
          enqueueFinalize(streamEpoch, () => {
            // Cache the streamed turn under the SAME signature a whole-message
            // speak() would use, so a later manual replay is an instant hit.
            if (msgId && bag.length && !streamAbandoned) cachePut(msgId, sig, bag);
            endPlayback();
          });
          streamSpokenLen = finalFull.length;
        } else {
          endPlayback();
        }
        streamActive = false;
        streamTurnEnded = true;
        return;                          // never ALSO speak() — that's the double-audio bug
      }

      // ---- streaming path did not engage: normal whole-message autoplay ----
      streamTurnEnded = true;
      if (!cfg.autoplay) return;
      const ch = await freshCharacter(character);
      if (!voiceEnabledFor(ch)) return;
      await speak(message, ch);
    } catch (e) {
      host.log('autoplay failed', e);
    }
  }));

  disposers.push(host.events.on('chat-closed', () => {
    stopAudio();
    resetStreamTurn();
    clearAudioCache();
  }));

  host.log('Pocket TTS Voice active. Server:', cfg.serverUrl, '| clones:', clones.length);
}

export function deactivate() {
  stopAudio();
  resetStreamTurn();
  utterQueue = [];
  clearAudioCache();
  if (stopBtnEl) {
    try { stopBtnEl.remove(); } catch (e) { /* ignore */ }
    stopBtnEl = null;
  }
  if (stopBtnStyleEl) {
    try { stopBtnStyleEl.remove(); } catch (e) { /* ignore */ }
    stopBtnStyleEl = null;
  }
  if (typeof charFieldDisposer === 'function') {
    try { charFieldDisposer(); } catch (e) { /* ignore */ }
    charFieldDisposer = null;
  }
  while (disposers.length) {
    const d = disposers.pop();
    try { if (typeof d === 'function') d(); } catch (e) { if (host) host.log('dispose failed', e); }
  }
}
