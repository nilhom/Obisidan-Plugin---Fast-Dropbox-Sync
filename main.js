"use strict";
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);

// src/main.ts
var main_exports = {};
__export(main_exports, {
  default: () => FastDropboxSyncPlugin
});
module.exports = __toCommonJS(main_exports);
var import_obsidian2 = require("obsidian");

// src/dropbox.ts
var import_obsidian = require("obsidian");
var API_BASE = "https://api.dropboxapi.com/2";
var CONTENT_BASE = "https://content.dropboxapi.com/2";
var TOKEN_URL = "https://api.dropbox.com/oauth2/token";
var MAX_UPLOAD_BYTES = 150 * 1024 * 1024;
var DropboxCursorResetError = class extends Error {
  constructor() {
    super("Dropbox sync cursor expired; a full remote listing is required.");
    this.name = "DropboxCursorResetError";
  }
};
var DropboxPathNotFoundError = class extends Error {
  constructor() {
    super("Dropbox path was not found.");
    this.name = "DropboxPathNotFoundError";
  }
};
var DropboxClient = class {
  constructor(getToken) {
    this.getToken = getToken;
    this.knownFolders = /* @__PURE__ */ new Set();
  }
  static async exchangeCode(clientId, code, verifier) {
    const body = new URLSearchParams({
      code,
      grant_type: "authorization_code",
      client_id: clientId,
      code_verifier: verifier
    });
    const response = await (0, import_obsidian.requestUrl)({
      url: TOKEN_URL,
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: body.toString(),
      throw: false
    });
    if (response.status < 200 || response.status >= 300) {
      throw new Error(readDropboxError(response.text, response.status));
    }
    return response.json;
  }
  static async refreshToken(clientId, refreshToken) {
    const body = new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: refreshToken,
      client_id: clientId
    });
    const response = await (0, import_obsidian.requestUrl)({
      url: TOKEN_URL,
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: body.toString(),
      throw: false
    });
    if (response.status < 200 || response.status >= 300) {
      throw new Error(readDropboxError(response.text, response.status));
    }
    return response.json;
  }
  async listFolder(path, cursor) {
    if (cursor) {
      return this.callJson(
        `${API_BASE}/files/list_folder/continue`,
        { cursor }
      );
    }
    return this.callJson(`${API_BASE}/files/list_folder`, {
      path,
      recursive: true,
      include_deleted: true,
      include_non_downloadable_files: false
    });
  }
  rememberFolder(path) {
    const segments = path.split("/").filter(Boolean);
    let current = "";
    for (const segment of segments) {
      current += `/${segment}`;
      this.knownFolders.add(current.toLowerCase());
    }
  }
  async ensureFolder(path) {
    const segments = path.split("/").filter(Boolean);
    let current = "";
    for (const segment of segments) {
      current += `/${segment}`;
      const key = current.toLowerCase();
      if (this.knownFolders.has(key)) continue;
      try {
        const metadata = await this.callJson(
          `${API_BASE}/files/get_metadata`,
          { path: current }
        );
        if (metadata[".tag"] !== "folder") {
          throw new Error(`Dropbox path \u201C${current}\u201D exists but is not a folder.`);
        }
      } catch (error) {
        if (!(error instanceof DropboxPathNotFoundError)) throw error;
        await this.callJson(`${API_BASE}/files/create_folder_v2`, {
          path: current,
          autorename: false
        });
      }
      this.knownFolders.add(key);
    }
  }
  async download(path) {
    const token = await this.getToken();
    const response = await (0, import_obsidian.requestUrl)({
      url: `${CONTENT_BASE}/files/download`,
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Dropbox-API-Arg": JSON.stringify({ path })
      },
      throw: false
    });
    if (response.status < 200 || response.status >= 300) {
      throw new Error(readDropboxError(response.text, response.status));
    }
    return response.arrayBuffer;
  }
  async upload(path, data, clientModified) {
    if (data.byteLength > MAX_UPLOAD_BYTES) {
      throw new Error(
        `\u201C${path}\u201D is larger than Dropbox's 150 MB single-upload limit. Large-file upload sessions are not supported in v1.`
      );
    }
    const token = await this.getToken();
    const response = await (0, import_obsidian.requestUrl)({
      url: `${CONTENT_BASE}/files/upload`,
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/octet-stream",
        "Dropbox-API-Arg": JSON.stringify({
          path,
          mode: "overwrite",
          autorename: false,
          mute: true,
          client_modified: new Date(clientModified).toISOString()
        })
      },
      body: data,
      throw: false
    });
    if (response.status < 200 || response.status >= 300) {
      throw new Error(readDropboxError(response.text, response.status));
    }
    return response.json;
  }
  async callJson(url, body) {
    const token = await this.getToken();
    const response = await (0, import_obsidian.requestUrl)({
      url,
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify(body),
      throw: false
    });
    if (response.status < 200 || response.status >= 300) {
      if (response.status === 409 && url.endsWith("/files/list_folder/continue") && isCursorReset(response.text)) {
        throw new DropboxCursorResetError();
      }
      if (response.status === 409 && isPathNotFound(response.text)) {
        throw new DropboxPathNotFoundError();
      }
      throw new Error(readDropboxError(response.text, response.status));
    }
    return response.json;
  }
};
function isCursorReset(body) {
  try {
    const parsed = JSON.parse(body);
    return parsed.error?.[".tag"] === "reset";
  } catch {
    return false;
  }
}
function isPathNotFound(body) {
  try {
    const parsed = JSON.parse(body);
    return parsed.error?.path?.[".tag"] === "not_found" || parsed.error_summary?.includes("path/not_found") === true;
  } catch {
    return false;
  }
}
function readDropboxError(body, status) {
  let detail = body;
  try {
    const parsed = JSON.parse(body);
    detail = parsed.error_summary ?? body;
  } catch {
  }
  if (status === 401) {
    return "Dropbox authorization expired or was revoked. Reconnect in plugin settings.";
  }
  if (status === 429) {
    return "Dropbox rate limit reached. Wait briefly, then try Sync now again.";
  }
  return `Dropbox request failed (${status}): ${detail || "No details returned."}`;
}
async function createPkcePair() {
  const randomBytes = crypto.getRandomValues(new Uint8Array(64));
  const verifier = toBase64Url(randomBytes);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return { verifier, challenge: toBase64Url(new Uint8Array(digest)) };
}
function toBase64Url(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

// src/main.ts
var DEFAULT_SETTINGS = {
  appKey: "",
  localFolder: "",
  remoteFolder: "",
  overwriteStrategy: "newest",
  accessToken: "",
  refreshToken: "",
  accessTokenExpiresAt: 0,
  cursor: "",
  files: {}
};
var MAX_REFRESH_EARLY_MS = 6e4;
var FastDropboxSyncPlugin = class extends import_obsidian2.Plugin {
  constructor() {
    super(...arguments);
    this.settings = { ...DEFAULT_SETTINGS };
    this.syncing = false;
  }
  async onload() {
    await this.loadSettings();
    this.settingTab = new FastDropboxSettingTab(this.app, this);
    this.addSettingTab(this.settingTab);
    this.statusBar = this.addStatusBarItem();
    this.statusBar.addClass("fast-dropbox-sync-status");
    this.statusBar.setText("Sync now");
    this.statusBar.setAttribute("aria-label", "Sync the selected vault folder with Dropbox");
    this.statusBar.addEventListener("click", () => void this.syncVault());
    this.addCommand({
      id: "sync-now",
      name: "Sync now",
      callback: () => void this.syncVault()
    });
  }
  async loadSettings() {
    const loaded = await this.loadData();
    this.settings = {
      ...DEFAULT_SETTINGS,
      ...loaded,
      files: loaded?.files ?? {}
    };
  }
  async saveSettings() {
    await this.saveData(this.settings);
  }
  async connectWithCode(code, verifier) {
    const clientId = this.settings.appKey.trim();
    const token = await DropboxClient.exchangeCode(clientId, code.trim(), verifier);
    this.applyToken(token);
    this.settings.cursor = "";
    this.settings.files = {};
    await this.saveSettings();
    this.refreshSettingTab();
  }
  async disconnect() {
    this.settings.accessToken = "";
    this.settings.refreshToken = "";
    this.settings.accessTokenExpiresAt = 0;
    this.settings.cursor = "";
    this.settings.files = {};
    await this.saveSettings();
    this.refreshSettingTab();
  }
  async syncVault() {
    if (this.syncing) return;
    let localFolder;
    try {
      localFolder = cleanLocalFolder(this.settings.localFolder);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      new import_obsidian2.Notice(message, 1e4);
      return;
    }
    if (!localFolder) {
      new import_obsidian2.Notice("Choose a vault folder to sync in Fast Dropbox Sync settings.");
      return;
    }
    if (isIgnored(localFolder, this.app.vault.configDir)) {
      new import_obsidian2.Notice("The selected vault folder is excluded from sync.");
      return;
    }
    const syncFolder = this.app.vault.getFolderByPath(localFolder);
    if (!syncFolder) {
      new import_obsidian2.Notice(`The selected vault folder \u201C${localFolder}\u201D no longer exists.`);
      return;
    }
    if (!this.settings.accessToken || !this.settings.refreshToken) {
      new import_obsidian2.Notice("Connect Dropbox in Fast Dropbox Sync settings before syncing.");
      return;
    }
    this.syncing = true;
    this.setSyncStatus("Syncing\u2026");
    this.refreshSettingTab();
    try {
      const client = new DropboxClient(async () => this.getValidAccessToken());
      await this.runSync(client, localFolder, syncFolder);
      this.setSyncStatus("Synced");
      new import_obsidian2.Notice("Dropbox sync complete.");
    } catch (error) {
      this.setSyncStatus("Sync error");
      const message = error instanceof Error ? error.message : String(error);
      console.error("Fast Dropbox Sync failed", error);
      new import_obsidian2.Notice(`Dropbox sync failed: ${message}`, 1e4);
    } finally {
      this.syncing = false;
      this.refreshSettingTab();
    }
  }
  isSyncing() {
    return this.syncing;
  }
  refreshSettingTab() {
    this.settingTab?.refresh();
  }
  async runSync(client, localFolder, syncFolder) {
    const remoteBase = cleanRemoteFolder(this.settings.remoteFolder);
    const configDir = this.app.vault.configDir;
    await client.ensureFolder(remoteBase ? `/${remoteBase}` : "");
    const initialCursor = this.settings.cursor || void 0;
    const remoteFiles = /* @__PURE__ */ new Map();
    if (initialCursor) {
      for (const [key, state] of Object.entries(this.settings.files)) {
        if (!isWithinFolder(key, localFolder)) continue;
        remoteFiles.set(key, {
          ".tag": "file",
          name: state.remotePath.split("/").pop() ?? "",
          path_display: state.remotePath,
          path_lower: state.remotePath.toLowerCase(),
          rev: state.remoteRev,
          client_modified: state.remoteClientModified,
          server_modified: state.remoteClientModified,
          size: 0
        });
      }
    }
    let response;
    try {
      response = await client.listFolder(remoteBase ? `/${remoteBase}` : "", initialCursor);
    } catch (error) {
      if (!(error instanceof DropboxCursorResetError) || !initialCursor) throw error;
      remoteFiles.clear();
      response = await client.listFolder(remoteBase ? `/${remoteBase}` : "");
    }
    let latestCursor = response.cursor;
    do {
      for (const entry of response.entries) {
        if (entry[".tag"] === "folder") {
          client.rememberFolder(entry.path_display);
          continue;
        }
        const relative = relativeRemotePath(entry.path_display, remoteBase);
        if (!relative || !isWithinFolder(relative, localFolder) || isIgnored(relative, configDir)) {
          continue;
        }
        const key = pathKey(relative);
        if (entry[".tag"] === "deleted") {
          remoteFiles.delete(key);
          delete this.settings.files[key];
        } else if (entry[".tag"] === "file") {
          remoteFiles.set(key, entry);
        }
      }
      if (response.has_more) {
        response = await client.listFolder("", latestCursor);
        latestCursor = response.cursor;
      }
    } while (response.has_more);
    const localFiles = /* @__PURE__ */ new Map();
    for (const file of getFilesInFolder(syncFolder)) {
      const normalized = (0, import_obsidian2.normalizePath)(file.path);
      if (isIgnored(normalized, configDir)) continue;
      localFiles.set(pathKey(normalized), file);
    }
    const keys = /* @__PURE__ */ new Set([...localFiles.keys(), ...remoteFiles.keys()]);
    let processed = 0;
    for (const key of keys) {
      const local = localFiles.get(key);
      const remote = remoteFiles.get(key);
      if (!local && !remote) continue;
      const state = this.settings.files[key];
      if (!local && remote) {
        await this.downloadRemoteFile(client, remote, remoteBase, localFolder, key);
      } else if (local && !remote) {
        await this.uploadLocalFile(client, local, remoteBase, key);
      } else if (local && remote) {
        await this.reconcileFile(
          client,
          local,
          remote,
          remoteBase,
          localFolder,
          key,
          state
        );
      }
      processed++;
      if (processed % 10 === 0) {
        this.statusBar?.setText(`Syncing\u2026 ${processed}/${keys.size}`);
        await this.saveSettings();
      }
    }
    this.settings.cursor = latestCursor;
    await this.saveSettings();
  }
  async reconcileFile(client, local, remote, remoteBase, localFolder, key, state) {
    if (!remote.rev || !remote.client_modified) {
      throw new Error(`Dropbox returned incomplete metadata for \u201C${remote.path_display}\u201D.`);
    }
    const localChanged = !state || local.stat.mtime !== state.localMtime;
    const remoteChanged = !state || remote.rev !== state.remoteRev;
    if (!localChanged && !remoteChanged) return;
    if (localChanged && !remoteChanged) {
      await this.uploadLocalFile(client, local, remoteBase, key);
      return;
    }
    if (!localChanged && remoteChanged) {
      await this.downloadRemoteFile(
        client,
        remote,
        remoteBase,
        localFolder,
        key,
        local.path,
        local.stat.mtime
      );
      return;
    }
    const remoteModifiedAt = Date.parse(remote.client_modified);
    if (!Number.isFinite(remoteModifiedAt)) {
      throw new Error(`Dropbox returned an invalid modification time for \u201C${remote.path_display}\u201D.`);
    }
    if (local.stat.mtime > remoteModifiedAt) {
      await this.uploadLocalFile(client, local, remoteBase, key);
    } else {
      await this.downloadRemoteFile(
        client,
        remote,
        remoteBase,
        localFolder,
        key,
        local.path,
        local.stat.mtime
      );
    }
  }
  async uploadLocalFile(client, local, remoteBase, key) {
    const remotePath = joinRemotePath(remoteBase, local.path);
    await client.ensureFolder(remoteParentPath(remotePath));
    const data = await this.app.vault.adapter.readBinary(local.path);
    const metadata = await client.upload(remotePath, data, local.stat.mtime);
    this.settings.files[key] = stateFromDropbox(metadata, local.stat.mtime, local.path);
  }
  async downloadRemoteFile(client, remote, remoteBase, localFolder, key, existingLocalPath, expectedLocalMtime = null) {
    if (!remote.rev || !remote.client_modified) {
      throw new Error(`Dropbox returned incomplete metadata for \u201C${remote.path_display}\u201D.`);
    }
    const relative = relativeRemotePath(remote.path_display, remoteBase);
    if (!relative || !isWithinFolder(relative, localFolder) || isIgnored(relative, this.app.vault.configDir)) {
      return;
    }
    const localPath = existingLocalPath ?? (0, import_obsidian2.normalizePath)(relative);
    const existing = this.app.vault.getAbstractFileByPath(localPath);
    if (existing && !(existing instanceof import_obsidian2.TFile)) {
      throw new Error(`Cannot download \u201C${relative}\u201D: a folder already exists at that path.`);
    }
    await ensureParentFolders(this.app, localPath);
    const data = await client.download(remote.path_display);
    const currentStat = await this.app.vault.adapter.stat(localPath);
    if (expectedLocalMtime === null && currentStat || expectedLocalMtime !== null && (!currentStat || currentStat.mtime !== expectedLocalMtime)) {
      throw new Error(`\u201C${localPath}\u201D changed during sync; nothing was overwritten. Run Sync now again.`);
    }
    await this.app.vault.adapter.writeBinary(localPath, data);
    const stat = await this.app.vault.adapter.stat(localPath);
    if (!stat) throw new Error(`Downloaded \u201C${relative}\u201D but could not read its file metadata.`);
    this.settings.files[key] = {
      remotePath: remote.path_display,
      remoteRev: remote.rev,
      remoteClientModified: remote.client_modified,
      localMtime: stat.mtime
    };
  }
  async getValidAccessToken() {
    if (this.settings.accessToken && Date.now() < this.settings.accessTokenExpiresAt - MAX_REFRESH_EARLY_MS) {
      return this.settings.accessToken;
    }
    if (!this.settings.refreshToken) {
      throw new Error("Dropbox authorization expired. Reconnect in plugin settings.");
    }
    const token = await DropboxClient.refreshToken(
      this.settings.appKey.trim(),
      this.settings.refreshToken
    );
    this.applyToken(token);
    await this.saveSettings();
    return this.settings.accessToken;
  }
  applyToken(token) {
    this.settings.accessToken = token.access_token;
    this.settings.refreshToken = token.refresh_token ?? this.settings.refreshToken;
    this.settings.accessTokenExpiresAt = Date.now() + token.expires_in * 1e3;
  }
  setSyncStatus(text) {
    this.statusBar?.setText(text);
  }
};
var FastDropboxSettingTab = class extends import_obsidian2.PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }
  getSettingDefinitions() {
    return [
      {
        type: "group",
        heading: "Fast Dropbox Sync",
        items: [
          {
            name: "Dropbox app key",
            desc: "The App key from your Dropbox developer app.",
            control: {
              type: "text",
              key: "appKey",
              placeholder: "Enter your Dropbox app key",
              defaultValue: ""
            }
          },
          {
            name: "Vault folder to sync",
            desc: "Only this existing folder and its contents are inspected or synced.",
            control: {
              type: "folder",
              key: "localFolder",
              includeRoot: false,
              defaultValue: "",
              disabled: () => this.plugin.isSyncing(),
              filter: (folder) => !isIgnored(folder.path, this.app.vault.configDir),
              validate: (value) => {
                let folder;
                try {
                  folder = cleanLocalFolder(value);
                } catch (error) {
                  return error instanceof Error ? error.message : String(error);
                }
                if (!folder) return "Choose a vault folder to sync.";
                if (isIgnored(folder, this.app.vault.configDir)) {
                  return "This folder is excluded from sync.";
                }
                if (!this.app.vault.getFolderByPath(folder)) {
                  return "Choose an existing vault folder.";
                }
              }
            }
          },
          {
            name: "Dropbox connection",
            render: (setting) => {
              const connected = Boolean(this.plugin.settings.refreshToken);
              setting.setDesc(
                connected ? "Connected. Tokens are stored in this plugin's data; protect your Obsidian profile." : "Connect securely using Dropbox OAuth with PKCE. Choose App Folder access and enable the required file read/write scopes."
              );
              setting.addButton(
                (button) => button.setButtonText(connected ? "Reconnect" : "Connect").setCta().setDisabled(this.plugin.isSyncing()).onClick(() => {
                  if (!this.plugin.settings.appKey) {
                    new import_obsidian2.Notice("Enter the Dropbox app key first.");
                    return;
                  }
                  void beginDropboxConnect(this.app, this.plugin);
                })
              );
              setting.addButton(
                (button) => button.setButtonText("Disconnect").setDisabled(!connected || this.plugin.isSyncing()).onClick(async () => {
                  try {
                    await this.plugin.disconnect();
                  } catch (error) {
                    const message = error instanceof Error ? error.message : String(error);
                    new import_obsidian2.Notice(`Could not save Dropbox settings: ${message}`, 1e4);
                  }
                })
              );
            }
          },
          {
            name: "Dropbox subfolder",
            desc: "Path inside the Dropbox app folder. Leave blank to use its root.",
            control: {
              type: "text",
              key: "remoteFolder",
              placeholder: "/My Vault",
              defaultValue: "",
              disabled: () => this.plugin.isSyncing()
            }
          },
          {
            name: "Overwrite behavior",
            desc: "When both copies changed, the newer modification time wins. Ties use Dropbox's copy.",
            control: {
              type: "dropdown",
              key: "overwriteStrategy",
              options: { newest: "Newest version wins" },
              defaultValue: "newest",
              disabled: () => this.plugin.isSyncing()
            }
          },
          {
            name: "Manual sync",
            desc: "V1 syncs only when you press Sync now. Automatic sync is planned for a future version.",
            render: (setting) => {
              setting.addButton(
                (button) => button.setButtonText(this.plugin.isSyncing() ? "Syncing\u2026" : "Sync now").setCta().setDisabled(
                  this.plugin.isSyncing() || !this.plugin.settings.refreshToken || !this.plugin.settings.localFolder
                ).onClick(() => void this.plugin.syncVault())
              );
            }
          }
        ]
      }
    ];
  }
  display() {
    this.renderLegacy();
  }
  refresh() {
    if (typeof this.update === "function") this.update();
    else this.renderLegacy();
  }
  async setControlValue(key, value) {
    if (typeof value !== "string") {
      throw new Error(`Invalid value for setting \u201C${key}\u201D.`);
    }
    switch (key) {
      case "appKey": {
        const appKey = value.trim();
        if (appKey !== this.plugin.settings.appKey && this.plugin.settings.refreshToken) {
          this.plugin.settings.accessToken = "";
          this.plugin.settings.refreshToken = "";
          this.plugin.settings.accessTokenExpiresAt = 0;
          this.resetSyncState();
        }
        this.plugin.settings.appKey = appKey;
        break;
      }
      case "localFolder": {
        const localFolder = cleanLocalFolder(value);
        if (localFolder !== this.plugin.settings.localFolder) this.resetSyncState();
        this.plugin.settings.localFolder = localFolder;
        break;
      }
      case "remoteFolder": {
        const remoteFolder = value.trim();
        if (remoteFolder !== this.plugin.settings.remoteFolder) this.resetSyncState();
        this.plugin.settings.remoteFolder = remoteFolder;
        break;
      }
      case "overwriteStrategy":
        if (value !== "newest") throw new Error(`Unsupported overwrite behavior: ${value}`);
        this.plugin.settings.overwriteStrategy = value;
        break;
      default:
        throw new Error(`Unknown Fast Dropbox Sync setting: ${key}`);
    }
    await this.plugin.saveSettings();
  }
  resetSyncState() {
    this.plugin.settings.cursor = "";
    this.plugin.settings.files = {};
  }
  async saveLegacyControl(key, value) {
    try {
      await this.setControlValue(key, value);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      new import_obsidian2.Notice(`Could not save Fast Dropbox Sync settings: ${message}`, 1e4);
    }
  }
  renderLegacy() {
    const { containerEl } = this;
    containerEl.empty();
    new import_obsidian2.Setting(containerEl).setName("Fast Dropbox Sync").setDesc("V1 syncs only when you press Sync now. Automatic sync is planned for a future version.").setHeading();
    new import_obsidian2.Setting(containerEl).setName("Dropbox app key").setDesc("The App key from your Dropbox developer app.").addText(
      (text) => text.setPlaceholder("Enter your Dropbox app key").setValue(this.plugin.settings.appKey).onChange((value) => void this.saveLegacyControl("appKey", value))
    );
    new import_obsidian2.Setting(containerEl).setName("Vault folder to sync").setDesc("Only this existing folder and its contents are inspected or synced.").addText(
      (text) => text.setPlaceholder("Notes").setValue(this.plugin.settings.localFolder).setDisabled(this.plugin.isSyncing()).onChange((value) => void this.saveLegacyControl("localFolder", value))
    );
    new import_obsidian2.Setting(containerEl).setName("Dropbox connection").setDesc(
      this.plugin.settings.refreshToken ? "Connected. Tokens are stored in this plugin's data; protect your Obsidian profile." : "Connect securely using Dropbox OAuth with PKCE. Choose App Folder access and enable the required file read/write scopes."
    ).addButton(
      (button) => button.setButtonText(this.plugin.settings.refreshToken ? "Reconnect" : "Connect").setCta().setDisabled(this.plugin.isSyncing()).onClick(() => {
        if (!this.plugin.settings.appKey) {
          new import_obsidian2.Notice("Enter the Dropbox app key first.");
          return;
        }
        void beginDropboxConnect(this.app, this.plugin);
      })
    ).addButton(
      (button) => button.setButtonText("Disconnect").setDisabled(!this.plugin.settings.refreshToken || this.plugin.isSyncing()).onClick(async () => {
        try {
          await this.plugin.disconnect();
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          new import_obsidian2.Notice(`Could not save Dropbox settings: ${message}`, 1e4);
        }
      })
    );
    new import_obsidian2.Setting(containerEl).setName("Dropbox subfolder").setDesc("Path inside the Dropbox app folder. Leave blank to use its root.").addText(
      (text) => text.setPlaceholder("/My Vault").setValue(this.plugin.settings.remoteFolder).setDisabled(this.plugin.isSyncing()).onChange((value) => void this.saveLegacyControl("remoteFolder", value))
    );
    new import_obsidian2.Setting(containerEl).setName("Overwrite behavior").setDesc("When both copies changed, the newer modification time wins. Ties use Dropbox's copy.").addDropdown(
      (dropdown) => dropdown.addOption("newest", "Newest version wins").setValue(this.plugin.settings.overwriteStrategy).setDisabled(this.plugin.isSyncing()).onChange((value) => void this.saveLegacyControl("overwriteStrategy", value))
    );
    new import_obsidian2.Setting(containerEl).setName("Manual sync").setDesc("Compare the selected folder with Dropbox and transfer only changed files.").addButton((button) => {
      button.setButtonText(this.plugin.isSyncing() ? "Syncing\u2026" : "Sync now").setCta().setDisabled(
        this.plugin.isSyncing() || !this.plugin.settings.refreshToken || !this.plugin.settings.localFolder
      ).onClick(() => {
        void this.plugin.syncVault().finally(() => this.refresh());
        this.refresh();
      });
    });
  }
};
var DropboxCodeModal = class extends import_obsidian2.Modal {
  constructor(app, plugin, verifier) {
    super(app);
    this.plugin = plugin;
    this.verifier = verifier;
    this.code = "";
  }
  onOpen() {
    const { contentEl } = this;
    contentEl.createEl("h2", { text: "Finish Dropbox connection" });
    contentEl.createEl("p", {
      text: "Approve access in the browser, copy the authorization code Dropbox displays, then paste it here."
    });
    new import_obsidian2.Setting(contentEl).setName("Authorization code").addText(
      (text) => text.setPlaceholder("Paste Dropbox code").onChange((value) => {
        this.code = value.trim();
      })
    );
    new import_obsidian2.Setting(contentEl).addButton(
      (button) => button.setButtonText("Connect").setCta().onClick(async () => {
        if (!this.code) {
          new import_obsidian2.Notice("Paste the authorization code first.");
          return;
        }
        button.setDisabled(true);
        try {
          await this.plugin.connectWithCode(this.code, this.verifier);
          new import_obsidian2.Notice("Dropbox connected.");
          this.close();
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          new import_obsidian2.Notice(`Dropbox connection failed: ${message}`, 1e4);
          button.setDisabled(false);
        }
      })
    );
  }
  onClose() {
    this.contentEl.empty();
  }
};
async function beginDropboxConnect(app, plugin) {
  try {
    const { verifier, challenge } = await createPkcePair();
    const params = new URLSearchParams({
      client_id: plugin.settings.appKey.trim(),
      response_type: "code",
      token_access_type: "offline",
      code_challenge: challenge,
      code_challenge_method: "S256",
      scope: "files.metadata.read files.metadata.write files.content.read files.content.write"
    });
    window.open(`https://www.dropbox.com/oauth2/authorize?${params.toString()}`);
    new DropboxCodeModal(app, plugin, verifier).open();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    new import_obsidian2.Notice(`Could not start Dropbox authorization: ${message}`, 1e4);
  }
}
function stateFromDropbox(metadata, localMtime, fallbackPath) {
  return {
    remotePath: metadata.path_display || fallbackPath,
    remoteRev: metadata.rev,
    remoteClientModified: metadata.client_modified,
    localMtime
  };
}
function cleanRemoteFolder(folder) {
  const cleaned = folder.replace(/\\/g, "/").split("/").filter((part) => part && part !== ".").join("/");
  if (cleaned.split("/").some((part) => part === "..")) {
    throw new Error("Dropbox subfolder cannot contain parent-directory segments.");
  }
  return cleaned;
}
function joinRemotePath(remoteBase, localPath) {
  const path = [remoteBase, localPath.replace(/\\/g, "/")].filter(Boolean).join("/");
  if (path.split("/").some((part) => part === "..")) {
    throw new Error(`Unsafe path cannot be uploaded: \u201C${localPath}\u201D.`);
  }
  return `/${path}`;
}
function remoteParentPath(path) {
  const lastSeparator = path.lastIndexOf("/");
  return lastSeparator > 0 ? path.slice(0, lastSeparator) : "";
}
function relativeRemotePath(remotePath, remoteBase) {
  const normalized = remotePath.replace(/\\/g, "/").replace(/^\/+/, "");
  const prefix = remoteBase ? `${remoteBase}/` : "";
  if (remoteBase && normalized.toLowerCase() === remoteBase.toLowerCase()) return "";
  if (remoteBase && !normalized.toLowerCase().startsWith(prefix.toLowerCase())) return "";
  return (0, import_obsidian2.normalizePath)(remoteBase ? normalized.slice(prefix.length) : normalized);
}
function pathKey(path) {
  return (0, import_obsidian2.normalizePath)(path).toLowerCase();
}
function cleanLocalFolder(folder) {
  const cleaned = folder.trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  if (cleaned.split("/").some((part) => part === "..")) {
    throw new Error("Vault folder cannot contain parent-directory segments.");
  }
  return cleaned ? (0, import_obsidian2.normalizePath)(cleaned) : "";
}
function isWithinFolder(path, folder) {
  const normalizedPath = (0, import_obsidian2.normalizePath)(path).replace(/^\/+/, "").toLowerCase();
  const normalizedFolder = cleanLocalFolder(folder).toLowerCase();
  return normalizedPath.startsWith(`${normalizedFolder}/`);
}
function isIgnored(path, configDir) {
  const normalized = (0, import_obsidian2.normalizePath)(path).replace(/^\/+|\/+$/g, "");
  if (!normalized || normalized.split("/").some((part) => part === "..")) return true;
  const lowerPath = normalized.toLowerCase();
  return [configDir, ".trash", ".git"].some((folder) => {
    const root = cleanLocalFolder(folder).toLowerCase();
    return root && (lowerPath === root || lowerPath.startsWith(`${root}/`));
  });
}
function getFilesInFolder(folder) {
  const files = [];
  const pending = [folder];
  while (pending.length > 0) {
    const current = pending.pop();
    if (!current) continue;
    for (const child of current.children) {
      if (child instanceof import_obsidian2.TFile) files.push(child);
      else if (child instanceof import_obsidian2.TFolder) pending.push(child);
    }
  }
  return files;
}
async function ensureParentFolders(app, path) {
  const segments = (0, import_obsidian2.normalizePath)(path).split("/");
  segments.pop();
  let current = "";
  for (const segment of segments) {
    current = current ? `${current}/${segment}` : segment;
    const existing = app.vault.getAbstractFileByPath(current);
    if (!existing) await app.vault.createFolder(current);
  }
}
