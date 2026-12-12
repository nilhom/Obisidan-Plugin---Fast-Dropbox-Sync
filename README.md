# Fast Dropbox Sync

An Obsidian community plugin for **manual, two-way Dropbox sync**. V1 syncs
only a selected vault folder, and only when you press **Sync now**; automatic
sync is intentionally not included. It keeps Dropbox's change cursor and
transfers only files that changed after the first sync.

Requires Obsidian 1.13.0 or later.

Licensed under the [MIT License](./LICENSE).

## V1 behavior

- **Sync now** is available in plugin settings, the status bar, and the command
  palette.
- Dropbox changes are fetched incrementally with `list_folder/continue` after
  the initial listing.
- The overwrite dropdown currently offers **Newest version wins**. When both
  copies changed since the last sync, local filesystem modification time is
  compared with Dropbox's `client_modified`; ties go to Dropbox.
- Choose an existing **Vault folder to sync**. Only files within that folder
  are inspected or transferred; the vault root cannot be selected. Dropbox
  paths retain the selected folder's vault-relative path. Changing the folder
  resets sync state and starts a fresh comparison.
- The configured Obsidian settings folder, `.trash/`, and `.git/` are excluded.
- OAuth uses PKCE and offline access. Refresh tokens are stored in the plugin's
  local data, which is **not encrypted by Obsidian**. Protect your device/profile.
- V1 does not propagate deletions. A file deleted on one side can be restored
  from the other side on the next sync.
- Single-request uploads are limited to 150 MB; larger files report an error.

## Set up Dropbox

1. Choose an existing vault folder in **Settings → Fast Dropbox Sync → Vault
   folder to sync**.
2. Create a Dropbox API app with **Scoped access** and **App folder** access.
3. Enable `files.metadata.read`, `files.metadata.write`,
   `files.content.read`, and `files.content.write`.
4. Copy the app key into **Settings → Fast Dropbox Sync → Dropbox app key**.
5. Choose **Connect**, approve access in the browser, then paste Dropbox's
   authorization code into the plugin dialog.
6. Optionally enter a subfolder inside the app folder. Missing folders are
   created automatically. Leave it blank to sync the app folder's root.
7. Press **Sync now**.

The initial sync enumerates the selected vault folder and the selected Dropbox
folder. On later syncs, the saved Dropbox cursor avoids a full remote listing;
only changed remote metadata is fetched, and file contents are transferred
only when needed.

## Build and install from source

Requires Node.js and npm.

```sh
npm install
npm run typecheck
npm run build
```

Copy `main.js` and `manifest.json` into
`<vault>/.obsidian/plugins/fast-dropbox-sync/`, then enable **Fast Dropbox Sync**
in Obsidian's Community plugins settings.

## Development

```sh
npm run dev
```

The build produces a single `main.js` bundle. Sync state, Dropbox cursor, and
credentials are stored by Obsidian in this plugin's data file.

## Releasing

Push a semantic-version tag matching `package.json` and `manifest.json` (for
example, `0.1.4`). The GitHub Actions release workflow type-checks and builds
the tagged source, creates a provenance attestation for `main.js`, then
publishes a GitHub release with `main.js` and `manifest.json`.
