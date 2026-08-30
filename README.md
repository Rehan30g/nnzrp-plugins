# NnzRP Plugins

Plugin monorepo for **[NnzRP](https://github.com/Rehan30g/NnzRP)**. Each plugin
is packaged into a `.nnzplugin` file; a build step also emits a **`registry.json`**
that the app's in-app **Discover** feature reads to list, describe, and install
plugins.

Plugins are **desktop / Electron only** (see the app's
`docs/PLUGIN_CREATOR_GUIDE.md` for why and for the full `host` API). This repo
does not change that — it only builds and distributes packages.

---

## Layout

```
nnzrp-plugins/
├── packages/
│   ├── _template/           copy this to start a new plugin (ignored by the build)
│   └── pocket-tts/          → id com.nnzrp.pocket-tts  (Pocket TTS reader; needs an external server)
├── scripts/
│   └── build.mjs            packages/* → dist/ + registry.json + index.html
├── .github/workflows/
│   └── pages.yml            build on push to main, publish dist/ to GitHub Pages
└── dist/                    (git-ignored) the GitHub Pages artifact
```

A plugin package is exactly what ships inside the `.nnzplugin` zip: `plugin.json`
at the **root**, `renderer/index.js`, optional `backend/index.js`, `assets/`,
`README.md`. Same shape the app extracts to `userData/plugins/<id>/`.

---

## Build

```
npm install
npm run build                 # all packages → dist/
npm run build:one pocket-tts
npm run registry              # regenerate registry.json only (no re-zip)

# override the URL baked into registry.json (CI passes the real Pages URL):
node scripts/build.mjs --base-url https://rehan30g.github.io/nnzrp-plugins
```

`dist/` after a build:

```
dist/
├── registry.json                                  the Discover feed
├── index.html                                     human-browsable list
└── plugins/<id>/
    ├── <pkgDir>-<version>.nnzplugin               installable package
    ├── README.md                                  shown in Discover before install
    └── <icon>                                     shown in Discover
```

---

## `registry.json` — the Discover contract

The build scans every `packages/*/plugin.json` and emits one entry per plugin.
Repo layout is deliberately **not** part of this contract: whether plugins live
here or in their own repos later, `registry.json` looks the same, and the app
only ever needs its URL.

```jsonc
{
  "schema": 1,
  "generatedAt": "2026-08-30T00:00:00.000Z",
  "baseUrl": "https://rehan30g.github.io/nnzrp-plugins",
  "plugins": [
    {
      "id": "com.nnzrp.pocket-tts",
      "name": "Pocket TTS Voice",
      "version": "1.6.0",
      "description": "…",
      "author": "NnzRP",
      "engineApi": "1.0",
      "permissions": ["network", "storage"],
      "hasBackend": false,
      "externalSetup": true,            // needs setup OUTSIDE the app — Discover must surface the README first
      "setupSummary": "Requires a running Pocket TTS server (pip install pocket-tts; pocket-tts serve) …",
      "tags": ["tts", "audio", "voice", "pocket-tts"],
      "minAppVersion": null,
      "iconUrl":     "https://…/plugins/com.nnzrp.pocket-tts/icon.svg",
      "readmeUrl":   "https://…/plugins/com.nnzrp.pocket-tts/README.md",
      "downloadUrl": "https://…/plugins/com.nnzrp.pocket-tts/pocket-tts-1.6.0.nnzplugin",
      "sha256": "…",                    // verify the download before extracting
      "sizeBytes": 12345,
      "homepage": "https://github.com/Rehan30g/nnzrp-plugins/tree/main/packages/pocket-tts",
      "updatedAt": "2026-08-30T00:00:00.000Z"
    }
  ]
}
```

### Discover client (to build in the app, later)

1. `fetch("<PAGES_URL>/registry.json")` — one configurable URL. Default:
   `https://rehan30g.github.io/nnzrp-plugins/registry.json`.
2. Filter out entries whose `engineApi` major ≠ the host's, or whose
   `minAppVersion` is newer than the app.
3. Render the list. For an entry with **`externalSetup: true`**, show
   `setupSummary` up front and require opening `readmeUrl` (rendered markdown)
   before the Install button is active — the TTS plugin does nothing until its
   server is running.
4. Install = download `downloadUrl`, check `sha256`, then hand the bytes to a
   new core IPC (`plugin:installFromBuffer` / `installFromUrl` — the app
   currently only installs from a local file path via `pickZip`).
5. **CORS:** the app's `host.net.fetch` is `window.fetch` and CORS-bound in
   every shell. GitHub Pages sends `Access-Control-Allow-Origin: *`; GitHub
   Release assets do **not** — which is why this repo publishes to Pages.

---

## Adding a plugin

1. `cp -r packages/_template packages/<my-plugin>` (dir name is free; the **`id`**
   in `plugin.json` is the real identity and must be unique + reverse-DNS).
2. Fill in `plugin.json`. The `nnzrp` block is optional metadata the app ignores
   and only Discover reads:
   - `externalSetup` (bool) — set `true` if anything outside the app is required.
   - `setupSummary` (string) — one line shown before install.
   - `tags` (string[]) — for filtering/search in Discover.
3. Write `renderer/index.js` (`export function activate(host)`), and a `README.md`
   that fully covers install + any external setup.
4. `npm run build:one <my-plugin>` and load `dist/plugins/<id>/*.nnzplugin` into
   the app via Settings → Plugins → *Install from .zip* to test.
5. Bump `version` on every change you want to reach an installed copy, commit,
   push to `main` — the workflow rebuilds and redeploys the registry.

### Versioning

Each plugin's `plugin.json` `version` is independent. There is no repo-wide
version. Bump the plugin you changed; the build stamps `updatedAt` and the app's
Discover can offer an update when the registry `version` is higher than the
installed one.

---

## Relationship to the app repo

- The app repo (`Rehan30g/NnzRP`) owns the **plugin runtime + `host` API** and
  `docs/PLUGIN_CREATOR_GUIDE.md`. This repo builds against that contract via
  `engineApi`.
- The app repo's own `plugins/` directory is for *first-party bundled* plugins
  that ship inside the app. This repo is for everything installed at runtime.
- `pocket-tts` currently also has a working copy in the app repo for
  local dev seeding; this repo is its distribution source of truth. Keep the two
  in sync or, once Discover lands, drop the app-repo copy.
