# Pocket TTS Voice

An NnzRP plugin (Electron only) that reads every character reply aloud through a
**[Pocket TTS](https://github.com/kyutai-labs/pocket-tts)** server (Kyutai Labs'
lightweight CPU text-to-speech). The server runs **separately** — this plugin is
a pure HTTP client and never starts, stops, or manages it.

> Renamed from **Conversation Voice** (`com.nnzrp.voice`). Per-character voice
> choices are read back under the old id, but plugin settings and uploaded voice
> clones do not migrate — re-do those in the Voice subtab (Plugins view) after updating.

## Prerequisite: run a Pocket TTS server

Pocket TTS is a normal Python package. Install it and start its server:

```bash
pip install pocket-tts          # or: uv add pocket-tts
pocket-tts serve                 # serves on http://localhost:8000 by default
```

CPU-only Linux wheels: `pip install pocket-tts --extra-index-url https://download.pytorch.org/whl/cpu`

Point the plugin's **Server URL** at wherever it listens (default
`http://127.0.0.1:8000`). If the server is unreachable the plugin shows a
toast and plays nothing.

> The Pocket TTS model has **poor Indonesian support** (Indonesian text is read
> with an English accent). That is a model limitation, not a plugin bug.

### HTTP contract the plugin expects

The plugin only needs a server that speaks this much of Pocket TTS's API:

- `GET {serverUrl}/health` -> `{"status":"healthy"}` — used by "Test connection".
- `POST {serverUrl}/tts` — `multipart/form-data`:
  - `text` — the text to speak.
  - **either** `voice_url` — a built-in voice name, or an `http(s)://` / `hf://`
    URL,
  - **or** `voice_wav` — a `.wav` file part (an uploaded clone).
  - `voice_url` and `voice_wav` are mutually exclusive; there is no `voice`
    field. The response body is the audio clip.

Any co-located server implementing that contract works; it does not have to be
`pocket-tts serve` itself.

## What this plugin adds

### "Voice" settings (a subtab in the app's Plugins view)

| Field | Default | Notes |
|---|---|---|
| Server URL | `http://127.0.0.1:8000` | Pocket TTS endpoint. |
| Play automatically | on | Play the voice as soon as a character reply finishes. |
| Play sentence by sentence | on | Split the reply per sentence and synthesise them in order while the previous one plays — the first audio comes out almost instantly. Turn off for one whole WAV file. |
| Read while the response is still streaming | on | Start reading each sentence as soon as the model finishes typing it, without waiting for the full reply. Needs "Play automatically" + "Play sentence by sentence" on and read mode `Whole reply text`. Turn off to go back to the old behaviour (read only after the reply is done). |
| Read mode | `Whole reply text` | `Whole reply text` or `Only dialogue inside quotes` (falls back to the whole text when there are no quotes). `Dialogue only` mode always waits for the reply to finish (not read while streaming). |
| Stop audio when a new reply arrives | on | Stop the old playback before the new one starts. |
| Default voice | `alba` | Used when a character has not picked a voice. |
| Voice clone | - | **Upload .wav** button — the file is stored in the plugin data directory (`plugin-data/com.nnzrp.pocket-tts/<slug>.wav`) and then appears as a `Clone: ...` option in the per-character voice dropdown. Each entry has a Delete button. |
| Test connection | - | `GET /health`, green (healthy) / red (not connected). |

Every change is saved immediately (`host.storage`, namespaced to the plugin).

### Per-character fields

- **Voice (Pocket TTS)** — dropdown: `(use plugin default)`, 26 built-in voices,
  then one `Clone: <name>` entry per `.wav` uploaded in the Voice subtab. A
  `clone:<slug>` value is sent by `speak()` as the `voice_wav` file part; a
  built-in name is sent as the `voice_url` field.
- **Mute voice for this character** — toggle, default **off** (so the character
  has a voice). Turn it on only when you want a specific character not to be read
  aloud.

Values are stored at `character.pluginData['com.nnzrp.pocket-tts']` (the `voiceId`
dropdown is read from the hidden input `#plugin-field-com-nnzrp-pocket-tts-voiceId`
that `charactersView.js` runs through `wireDropdown` — the save path is correct).
The old "Voice clone (.wav path on the server)" field and the old "Enable voice"
toggle are gone — that old toggle rendered unchecked by default, so every
character edit silently saved `enabled: false` and muted it; the old `enabled`
value is now ignored (`voiceEnabledFor` only checks `muted`). An old
`voiceClonePath` value is still honoured by `resolveVoice()` **only if it is an
`http(s)://` / `hf://` URL** (the `/tts` endpoint rejects local paths) — a plain
path value is logged once and then ignored, falling through to `voiceId` /
default.

Before each autoplay/replay the plugin calls `freshCharacter()` ->
`host.data.getCharacter(id)`, because `chatView` snapshots the character once
when a chat opens; without the refetch, a mid-session voice change would not
take effect until the chat is reopened.

### Uploading a voice clone

A mono `.wav`, roughly 10-20 seconds. The file goes into
`userData/plugin-data/com.nnzrp.pocket-tts/` via `host.assets.write`, not into the
plugin package folder — so a package reinstall/update never removes it (only an
explicit uninstall does). When used, `fetchTTS()` reads it back via
`host.assets.read(<slug>.wav)` and uploads it to the server as the `voice_wav`
multipart file part — not as a path. The `/tts` endpoint rejects a filesystem
path in `voice_url` and rejects `voice_url` + `voice_wav` together.

### Message actions & stop button

- The speaker button on every **assistant** message: click to play that reply;
  click again while that reply is playing to **stop it** (the title stays "Play
  voice" — a message-action icon cannot change per message). Playing another
  message stops the current one and starts the new one.
- The **"Stop voice"** button: a plugin-owned element that **only appears while
  audio is playing / being synthesised / queued** and disappears the moment
  playback stops / finishes / is stopped / fails. One click stops any playback
  (including still-queued sentences and, in "read while streaming" mode, the rest
  of this turn's sentences). The old composer button is gone: `chatView` renders
  plugin composer buttons once with no refresh, so their visibility cannot be
  tied to playback state via register/unregister.
  - **Position**: `showStopButton()` puts it as the FIRST child inside
    `.chat-input-container` (the floating composer box) with
    `position: static; margin: 0 auto 8px`, so it stacks right above the textarea
    via normal flow layout and automatically follows the composer's height +
    `env(safe-area-inset-bottom)` — no fragile hardcoded `bottom:` (an older
    version used `calc(24px + 64px)` and covered a composer taller than 64px). If
    `.chat-input-container` is not in the DOM (not on the chat page), the button
    is not shown. `.chat-input-container` itself is `pointer-events: none`, so the
    button sets `pointer-events: auto` on itself.
  - Built once lazily via `document.createElement`; detached from the DOM when
    idle and re-attached on each `showStopButton()`. Styling uses CSS tokens
    (`--accent-rose-soft`, `--accent-rose`, `--accent-rose-border`,
    `--radius-md`, `--shadow-popover`).
  - `showStopButton()` is called at the start of `speak()` (right after the epoch
    is claimed) and at the start of `playBlob()` (including the cache-hit path).
    `hideStopButton()` is called via `endPlayback()` — one helper that nulls
    `currentMessageId` and hides the button, used by `stopAudio()` and every
    normal/failed completion tail in `speak()`.
- The `chat-closed` event calls `stopAudio()` -> `endPlayback()`, so closing a
  chat while audio is playing also hides the button and clears the replay cache.
  The button element is only removed from the DOM in `deactivate()`.

### Replay cache (in-memory, transient)

Per-message audio Blobs are kept in an in-memory `Map` so a replay click does not
re-synthesise on the server. Key: `msg.id` + a signature of
`{ voice, read mode, sentence mode, hash of the extracted text }` — changing the
voice / read mode / sentence mode / message text (e.g. a swipe) produces a
different signature, so synthesis re-runs. Bounds: at most **12** messages **and**
~**48 MB** total — oldest evicted first. The cache is filled once a message is
fully synthesised (autoplay or manual replay), so the first replay after autoplay
is already instant; a partial result (failed / stopped mid-way) is never cached.
The cache is cleared on `chat-closed` and `deactivate()`. No disk persistence.

## The 26 built-in Pocket TTS voices

```
alba  jean  anna  vera  cosette  marius  javert  fantine  charles  paul
eponine  azelma  george  mary  jane  michael  eve  bill_boerst
peter_yearsley  stuart_bell  caro_davy  giovanni  lola  juergen  rafael  estelle
```

`giovanni` (it), `lola` (es), `juergen` (de), `rafael` (pt), `estelle` (fr) are
the per-language defaults; the rest are English.

## How `speak()` works

1. Resolve the voice -> a `{ kind, ... }` descriptor, in priority order:
   legacy `voiceClonePath` (used **only** if it is an `http(s)://`/`hf://` URL ->
   `{kind:'url'}`; a local path is logged once and ignored) -> `voiceId`
   (`clone:<slug>` -> `{kind:'clone', slug}` if the clone file exists, else
   `{kind:'default'}`; otherwise `{kind:'builtin', name}`) -> `{kind:'default'}`.
2. Take the text from `message.content`. `dialogue` mode joins every span between
   quotes (straight & curly), then strips markdown markers (`* _ ~ \` # >`),
   collapses whitespace, drops `---` lines, and caps at `MAX_TTS_CHARS`.
3. If **Play sentence by sentence** is on: `splitIntoChunks()` splits into
   sentences (soft cap ~280 chars, very short fragments merged). Otherwise: one
   chunk with the whole text.
4. Check the replay cache (`msg.id` + voice/mode/text signature). On a match,
   every `fetchTTS` is skipped and the stored Blobs are played through the same
   `playBlob()` (still respecting epoch / stop).
5. On a cache miss: a depth-1 pipeline — `fetchTTS(chunk n+1)` is `POST`ed to
   `{serverUrl}/tts` (`multipart/form-data`: `text`, then **`voice_url`**
   `<name|URL>` for a built-in/URL voice **or** the **`voice_wav`** file part
   `<slug>.wav` for a clone — never both, never a `voice` field) **before**
   awaiting `playBlob(chunk n)`. Before the first `fetchTTS`,
   `host.log('TTS voice ->', ...)` prints exactly what is being sent.
6. `playEpoch` (module-scoped) + `AbortController` cancel an in-flight pipeline on
   a new `speak()` / `stopAudio()` / stop button / `chat-closed` event. Each
   `Blob` is `revokeObjectURL`'d when its audio ends / errors / is replaced. Once
   the whole message is fully synthesised without interruption, its Blobs go into
   the replay cache.

A network failure or a non-OK response -> `host.ui.toast.error` (a 400 response
body is included so a wrong voice value can be traced), with no audio played and
no cache written.

## Read while the response is still streaming

When the **"Read while the response is still streaming"** toggle is on (default) —
and "Play automatically" + "Play sentence by sentence" are on, read mode is
`Whole reply text`, and the character is not muted — the plugin starts reading
each sentence **as soon as the model finishes typing it**, without waiting for
the full reply.

- **Data source**: `chatView.js` emits `assistant-message-chunk`
  `{ chatId, character, messageId, fullText }` from inside its streaming renderer,
  already throttled to ~50 ms (not per raw SSE chunk). `fullText` = the whole
  assistant text accumulated so far. `messageId` is null for a fresh reply (not
  yet persisted while streaming), and the real id for a swipe regenerate.
- **Shared queue**: the old one-shot `speak()` is replaced by an
  `enqueueUtterance()` queue + a single consumer loop. The consumer uses the same
  depth-1 prefetch pipeline and the same `playEpoch` / `AbortController` / stop
  button / `endPlayback()` / cache machinery as before — so the floating stop
  button, per-message stop, `stopOnNew`, and `chat-closed` teardown all keep
  working unchanged. `speak()` (manual replay, and the non-streaming fallback)
  now just pushes all of its sentences onto the same queue plus one finalize
  marker to write the cache.
- **Sentence boundary detection**: each chunk, `fullText` goes through the same
  `Whole reply text` transform (`extractFullText`), then the part after
  `streamSpokenLen` is scanned for a **certain** sentence boundary — the last
  fragment is treated as unfinished unless it ends with `. ! ? …` or a newline.
  Only sentences with a certain boundary are enqueued; the half-finished
  remainder waits for the next chunk.
- **Completion**: on `assistant-message-complete`, the unread tail is flushed
  through the queue, then once this turn's queue is truly drained its Blobs are
  written to the replay cache with the **same signature** as a non-streaming turn
  (voice + read mode + sentence mode + text hash), so a later manual replay is a
  cache hit. The `complete` handler then `return`s — it does not call `speak()`
  again (no double audio).
- **Abort / no `complete`**: there is deliberately **no idle timeout**. A
  streaming turn ends only on an explicit signal —
  `assistant-message-complete`, `assistant-generation-ended` (emitted by
  `chatView` on user abort / hard error), `user-message-sent` /
  `assistant-generation-started` (the next turn begins), a user stop,
  `chat-closed`, or `deactivate`. The stop button / per-message stop call
  `stopAudio()`, which clears the queue, sets `streamActive=false`, and discards
  this turn's `streamBlobs` (no partial cache). `assistant-generation-ended`
  marks the turn abandoned but lets whatever is already queued finish playing.
- **Fallback**: if any condition above is not met (toggle off, `Dialogue only`
  mode, autoplay off, character muted, or the app is not streaming so there are
  no chunks), `streamActive` stays `false` and `assistant-message-complete` runs
  `speak()` as usual — the old behaviour is unchanged.

## Build

From the repo root:

```
npm install                        # installs adm-zip
npm run build:one pocket-tts
# -> dist/plugins/com.nnzrp.pocket-tts/pocket-tts-<version>.nnzplugin
```

Or directly: `node scripts/build.mjs --plugin pocket-tts`.

## Permissions

`network` (calling the TTS server) and `storage` (saving config). No `backend`
component — the server lives outside the app.
