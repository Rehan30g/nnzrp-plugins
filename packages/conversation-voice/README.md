# Conversation Voice

Plugin NnzRP (khusus Electron) yang membacakan tiap balasan karakter memakai
**Pocket TTS**. Server TTS berjalan **terpisah** — plugin ini murni klien HTTP dan
tidak pernah menjalankan, mematikan, atau mengatur server.

## Prasyarat: jalankan server Pocket TTS

1. Buka `D:\2026\UIRENDERING`.
2. Jalankan `run_server.bat`, pilih **[1] CPU** atau **[2] CUDA**.
3. Server aktif di `http://127.0.0.1:8000`
   (`GET /health` -> `{"status":"healthy"}`).

Kalau server mati, plugin menampilkan pesan
_"server tidak aktif — jalankan run_server.bat di D:\2026\UIRENDERING"_ dan tidak
memutar apa pun.

> Model Pocket TTS **tidak mendukung bahasa Indonesia** dengan baik (teks ID
> dibaca beraksen English). Ini keterbatasan model, bukan bug plugin.

## Yang ditambahkan plugin ini

### Tab Settings "Voice"

| Field | Default | Keterangan |
|---|---|---|
| URL server | `http://127.0.0.1:8000` | Endpoint Pocket TTS. |
| Putar otomatis | aktif | Putar suara begitu balasan karakter selesai. |
| Putar per kalimat | aktif | Pecah balasan per kalimat, sintesis berurutan sambil kalimat sebelumnya diputar — audio pertama keluar hampir seketika. Matikan untuk satu file WAV utuh. |
| Bacakan sambil respons masih mengalir | aktif | Mulai membacakan tiap kalimat begitu selesai diketik model, tanpa menunggu balasan lengkap. Butuh "Putar otomatis" + "Putar per kalimat" aktif dan mode baca `Seluruh teks`. Matikan untuk kembali ke perilaku lama (baru dibacakan setelah balasan selesai). |
| Mode baca | `Seluruh teks` | `Seluruh teks` atau `Hanya dialog di dalam tanda kutip` (fallback ke seluruh teks kalau tak ada kutip). Mode `Hanya dialog` selalu menunggu balasan selesai (tidak dibacakan sambil mengalir). |
| Hentikan audio saat ada balasan baru | aktif | Stop pemutaran lama sebelum yang baru mulai. |
| Voice default | `alba` | Dipakai kalau karakter belum memilih voice. |
| Voice clone | - | Tombol **Unggah .wav** — file disimpan di direktori data plugin (`plugin-data/com.nnzrp.voice/<slug>.wav`) lalu muncul sebagai opsi `Clone: ...` di dropdown voice per karakter. Tiap entri punya tombol Hapus. |
| Tes koneksi | - | `GET /health`, hasil hijau (healthy) / merah (tak terhubung). |

Tiap perubahan langsung disimpan (`host.storage`, dinamespace ke plugin).

### Field per-karakter

- **Voice (Pocket TTS)** — dropdown: `(pakai default plugin)`, 26 suara bawaan,
  lalu satu entri `Clone: <nama>` untuk tiap `.wav` yang sudah diunggah di tab
  Voice. Nilai `clone:<slug>` dikirim `speak()` sebagai bagian file `voice_wav`;
  nama bawaan dikirim sebagai field `voice_url`.
- **Bisukan suara untuk karakter ini** — toggle, default **mati** (jadi karakter
  bersuara). Nyalakan hanya kalau ingin karakter tertentu tidak dibacakan.

Nilai tersimpan di `character.pluginData['com.nnzrp.voice']` (dropdown `voiceId`
dibaca dari hidden input `#plugin-field-com-nnzrp-voice-voiceId` yang di-`wireDropdown`
`charactersView.js` — jalur simpan sudah benar). Field lama
"Voice clone (path .wav di server)" dan toggle lama "Aktifkan suara" sudah
dihapus — toggle lama itu tampil tidak-tercentang secara default sehingga tiap
edit karakter diam-diam menyimpan `enabled: false` dan mematikan suaranya; nilai
`enabled` lama sekarang diabaikan (`voiceEnabledFor` hanya memeriksa `muted`).
Nilai `voiceClonePath` lama masih dihormati `resolveVoice()` **hanya kalau berupa
URL `http(s)://` / `hf://`** (endpoint `/tts` menolak path lokal) — nilai path
biasa dicatat sekali di log lalu diabaikan, jatuh ke `voiceId` / default.

Sebelum tiap autoplay/replay plugin memanggil `freshCharacter()` ->
`host.data.getCharacter(id)`, karena `chatView` menyimpan snapshot karakter
sekali saat chat dibuka; tanpa refetch, ganti voice di tengah sesi tidak akan
terpakai sampai chat dibuka ulang.

### Unggah voice clone

`.wav` mono ~10-20 detik. File masuk ke `userData/plugin-data/com.nnzrp.voice/`
via `host.assets.write`, bukan ke folder paket plugin — jadi reinstall/update
paket tidak menghapusnya (hanya uninstall eksplisit yang menghapus). Saat
dipakai, `fetchTTS()` membaca isinya kembali lewat `host.assets.read(<slug>.wav)`
dan mengunggahnya ke server sebagai bagian file `voice_wav` (multipart) — bukan
sebagai path. Endpoint `/tts` menolak path filesystem di `voice_url` dan menolak
`voice_url` + `voice_wav` sekaligus.

### Aksi pesan & tombol stop

- Tombol pengeras suara di tiap pesan **assistant**: klik untuk memutar balasan
  itu; klik lagi selagi balasan itu sedang diputar untuk **menghentikannya**
  (judul tetap "Putar suara" — ikon aksi pesan tidak bisa berubah per-pesan).
  Memutar pesan lain menghentikan yang sekarang lalu memulai yang baru.
- Tombol **stop "Hentikan suara"**: elemen milik plugin sendiri, **hanya muncul
  selagi ada audio yang sedang diputar / disintesis / antre** dan langsung hilang
  begitu pemutaran berhenti / selesai / dihentikan / gagal. Satu klik
  menghentikan pemutaran apa pun (termasuk kalimat yang masih antre dan, saat
  mode "bacakan sambil mengalir", sisa kalimat turn ini). Tombol composer lama
  dihapus: `chatView` merender tombol composer plugin sekali saja tanpa refresh,
  jadi visibilitasnya tidak bisa diikat ke status pemutaran lewat
  register/unregister.
  - **Posisi**: `showStopButton()` menaruhnya sebagai anak PERTAMA di dalam
    `.chat-input-container` (kotak composer mengambang) dengan
    `position: static; margin: 0 auto 8px`, jadi ia menumpuk tepat di atas
    textarea lewat aliran layout biasa dan otomatis ikut tinggi composer +
    `env(safe-area-inset-bottom)` — tanpa `bottom:` hardcoded yang rapuh (versi
    lama memakai `calc(24px + 64px)` dan malah menutupi composer yang lebih
    tinggi dari 64px). Kalau `.chat-input-container` tidak ada di DOM (bukan di
    halaman chat), tombol tidak ditampilkan. `.chat-input-container` sendiri
    `pointer-events: none`, jadi tombol meng-`pointer-events: auto` dirinya.
  - Dibangun sekali secara lazy lewat `document.createElement`; dilepas dari DOM
    saat idle dan dipasang ulang tiap `showStopButton()`. Styling memakai token
    CSS (`--accent-rose-soft`, `--accent-rose`, `--accent-rose-border`,
    `--radius-md`, `--shadow-popover`).
  - `showStopButton()` dipanggil di awal `speak()` (segera setelah epoch diklaim)
    dan di awal `playBlob()` (termasuk jalur cache-hit). `hideStopButton()`
    dipanggil lewat `endPlayback()` — satu helper yang me-null-kan
    `currentMessageId` dan menyembunyikan tombol, dipakai oleh `stopAudio()` dan
    tiap ekor penyelesaian normal/gagal di `speak()`.
- Event `chat-closed` memanggil `stopAudio()` -> `endPlayback()`, jadi menutup
  chat saat audio berjalan juga menyembunyikan tombol dan mengosongkan cache
  replay. Elemen tombol baru dibuang dari DOM hanya di `deactivate()`.

### Cache replay (sementara, di memori)

Blob audio per pesan disimpan di `Map` di memori supaya klik replay tidak
menyintesis ulang di server. Kunci: `msg.id` + tanda tangan
`{ voice, mode baca, mode per-kalimat, hash teks yang diekstrak }` — ganti voice
/ mode baca / mode per-kalimat / teks pesan (mis. swipe) membuat tanda tangan
berbeda sehingga sintesis diulang. Batas: maks **12** pesan **dan** total
~**48 MB** — yang terlama dibuang lebih dulu. Cache diisi begitu satu pesan
selesai disintesis penuh (autoplay maupun replay manual), sehingga replay
pertama setelah autoplay sudah instan; hasil sebagian (gagal / dihentikan di
tengah) tidak pernah di-cache. Cache dikosongkan pada `chat-closed` dan
`deactivate()`. Tidak ada persistensi ke disk.

## 26 voice bawaan Pocket TTS

```
alba  jean  anna  vera  cosette  marius  javert  fantine  charles  paul
eponine  azelma  george  mary  jane  michael  eve  bill_boerst
peter_yearsley  stuart_bell  caro_davy  giovanni  lola  juergen  rafael  estelle
```

`giovanni` (it), `lola` (es), `juergen` (de), `rafael` (pt), `estelle` (fr)
adalah default per-bahasa; sisanya English.

## Cara kerja `speak()`

1. Resolusi voice -> deskriptor `{ kind, ... }`, dengan urutan prioritas:
   `voiceClonePath` lama (dipakai **hanya** kalau URL `http(s)://`/`hf://` ->
   `{kind:'url'}`; path lokal dicatat sekali lalu diabaikan) -> `voiceId`
   (`clone:<slug>` -> `{kind:'clone', slug}` kalau file clone ada, kalau tidak
   `{kind:'default'}`; selain itu `{kind:'builtin', name}`) -> `{kind:'default'}`.
2. Ambil teks dari `message.content`. Mode `dialogue` menyambung semua potongan
   di antara tanda kutip (kutip lurus & lengkung), lalu buang penanda markdown
   (`* _ ~ \` # >`), rapikan spasi, buang baris `---`, potong di `MAX_TTS_CHARS`.
3. Kalau **Putar per kalimat** aktif: `splitIntoChunks()` memecah jadi kalimat
   (soft cap ~280 char, fragmen sangat pendek digabung). Kalau tidak: satu chunk
   berisi seluruh teks.
4. Cek cache replay (`msg.id` + tanda tangan voice/mode/teks). Kalau cocok, semua
   `fetchTTS` dilewati dan Blob tersimpan langsung diputar lewat `playBlob()`
   yang sama (tetap menghormati epoch / stop).
5. Kalau cache miss: pipeline kedalaman-1 — `fetchTTS(chunk n+1)` di-`POST
   {serverUrl}/tts` (`multipart/form-data`: `text`, lalu **`voice_url`**
   `<nama|URL>` untuk suara bawaan/URL **atau** bagian file **`voice_wav`**
   `<slug>.wav` untuk clone — tidak pernah keduanya, tidak pernah field `voice`)
   **sebelum** menunggu `playBlob(chunk n)` selesai diputar. Sebelum `fetchTTS`
   pertama, `host.log('TTS voice ->', ...)` mencetak persis apa yang dikirim.
6. `playEpoch` (module-scoped) + `AbortController` membatalkan pipeline yang
   masih jalan saat `speak()` baru / `stopAudio()` / tombol stop / event
   `chat-closed`. Tiap `Blob` di-`revokeObjectURL` saat audio selesai / error /
   diganti. Setelah seluruh pesan tersintesis penuh tanpa terputus, Blob-nya
   masuk cache replay.

Kegagalan jaringan atau respons non-OK -> `host.ui.toast.error` dalam bahasa
Indonesia (isi body respons 400 ikut ditampilkan agar nilai voice yang salah
bisa dilacak), tanpa memutar audio dan tanpa mengisi cache.

## Bacakan sambil respons masih mengalir

Kalau toggle **"Bacakan sambil respons masih mengalir"** aktif (default) — dan
"Putar otomatis" + "Putar per kalimat" aktif, mode baca `Seluruh teks`, karakter
tidak dibisukan — plugin mulai membacakan tiap kalimat **begitu kalimat itu
selesai diketik model**, tanpa menunggu balasan lengkap.

- **Sumber data**: `chatView.js` memancarkan `assistant-message-chunk`
  `{ chatId, character, messageId, fullText }` dari dalam renderer streaming-nya
  yang sudah ter-throttle ~50 ms (bukan tiap potongan SSE mentah). `fullText` =
  seluruh teks asisten yang terkumpul sejauh ini. `messageId` null untuk balasan
  baru (belum tersimpan saat streaming), berisi id asli untuk regenerasi swipe.
- **Antrean bersama**: `speak()` lama yang satu-tembak diganti jadi antrean
  `enqueueUtterance()` + satu consumer loop. Consumer memakai pipeline
  prefetch-kedalaman-1 dan mesin `playEpoch` / `AbortController` / tombol stop /
  `endPlayback()` / cache yang **sama persis** seperti sebelumnya — jadi tombol
  stop mengambang, stop per-pesan, `stopOnNew`, dan teardown `chat-closed` tetap
  bekerja tanpa perubahan. `speak()` (replay manual, dan fallback non-streaming)
  sekarang cuma memasukkan semua kalimatnya ke antrean yang sama plus satu
  penanda finalize untuk menulis cache.
- **Deteksi batas kalimat**: tiap chunk, `fullText` diproses lewat transform
  `Seluruh teks` yang sama (`extractFullText`), lalu bagian setelah
  `streamSpokenLen` dicari batas kalimat yang **pasti** — potongan terakhir
  dianggap belum selesai kecuali diakhiri `. ! ? …` atau baris baru. Hanya
  kalimat yang batasnya sudah pasti yang di-enqueue; sisa yang setengah jadi
  menunggu chunk berikutnya.
- **Selesai**: saat `assistant-message-complete`, ekor yang belum terbaca
  di-flush lewat antrean, lalu setelah antrean turn ini benar-benar habis
  Blob-nya ditulis ke cache replay dengan **tanda tangan yang sama** dengan turn
  non-streaming (voice + mode baca + mode per-kalimat + hash teks), sehingga
  replay manual sesudahnya jadi cache hit. Handler `complete` lalu `return` —
  tidak memanggil `speak()` lagi (tidak ada audio dobel).
- **Abort / tak ada `complete`**: `chatView` tidak memancarkan event saat
  generasi dibatalkan. Tombol stop / stop per-pesan memanggil `stopAudio()` yang
  mengosongkan antrean, menyetel `streamActive=false`, dan membuang `streamBlobs`
  turn ini (tak ada cache sebagian). Sebagai jaring pengaman, watchdog ~15 detik
  tanpa chunk/`complete` selagi `streamActive` menyelesaikan turn dengan mulus
  (biarkan yang sudah antre selesai diputar, jangan cache). `user-message-sent`
  mereset state turn apa pun kondisinya.
- **Fallback**: kalau salah satu syarat di atas tidak terpenuhi (toggle mati,
  mode `Hanya dialog`, autoplay mati, karakter dibisukan, atau app tidak
  streaming sehingga tidak ada chunk), `streamActive` tetap `false` dan
  `assistant-message-complete` menjalankan `speak()` seperti biasa — perilaku
  lama tidak berubah sedikit pun.

## Build

```
npm install            # memasang adm-zip (dependency)
npm run build:plugin    # -> dist-plugins/conversation-voice.nnzplugin
```

Atau langsung: `node scripts/build-plugin.mjs conversation-voice`.

## Izin

`network` (memanggil server TTS) dan `storage` (menyimpan konfigurasi). Tidak ada
komponen `backend` — server berada di luar aplikasi.
