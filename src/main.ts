import {
  App,
  Modal,
  Notice,
  Plugin,
  PluginSettingTab,
  Setting,
  TAbstractFile,
  TFile,
  TFolder,
  normalizePath,
} from "obsidian";
import type { SettingDefinitionItem } from "obsidian";
import {
  createPkcePair,
  DropboxClient,
  DropboxCursorResetError,
  DropboxEntry,
  DropboxFile,
  DropboxToken,
} from "./dropbox";

type OverwriteStrategy = "newest";

interface SyncedFileState {
  remotePath: string;
  remoteRev: string;
  remoteClientModified: string;
  localMtime: number;
}

interface PluginSettings {
  appKey: string;
  localFolder: string;
  remoteFolder: string;
  overwriteStrategy: OverwriteStrategy;
  accessToken: string;
  refreshToken: string;
  accessTokenExpiresAt: number;
  cursor: string;
  files: Record<string, SyncedFileState>;
}

const DEFAULT_SETTINGS: PluginSettings = {
  appKey: "",
  localFolder: "",
  remoteFolder: "",
  overwriteStrategy: "newest",
  accessToken: "",
  refreshToken: "",
  accessTokenExpiresAt: 0,
  cursor: "",
  files: {},
};

const MAX_REFRESH_EARLY_MS = 60_000;

export default class FastDropboxSyncPlugin extends Plugin {
  override settings = { ...DEFAULT_SETTINGS };
  private syncing = false;
  private statusBar?: HTMLElement;
  private settingTab?: FastDropboxSettingTab;

  override async onload(): Promise<void> {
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
      callback: () => void this.syncVault(),
    });
  }

  async loadSettings(): Promise<void> {
    const loaded = (await this.loadData()) as Partial<PluginSettings> | null;
    this.settings = {
      ...DEFAULT_SETTINGS,
      ...loaded,
      files: loaded?.files ?? {},
    };
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
  }

  async connectWithCode(code: string, verifier: string): Promise<void> {
    const clientId = this.settings.appKey.trim();
    const token = await DropboxClient.exchangeCode(clientId, code.trim(), verifier);
    this.applyToken(token);
    this.settings.cursor = "";
    this.settings.files = {};
    await this.saveSettings();
    this.refreshSettingTab();
  }

  async disconnect(): Promise<void> {
    this.settings.accessToken = "";
    this.settings.refreshToken = "";
    this.settings.accessTokenExpiresAt = 0;
    this.settings.cursor = "";
    this.settings.files = {};
    await this.saveSettings();
    this.refreshSettingTab();
  }

  async syncVault(): Promise<void> {
    if (this.syncing) return;
    let localFolder: string;
    try {
      localFolder = cleanLocalFolder(this.settings.localFolder);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      new Notice(message, 10000);
      return;
    }
    if (!localFolder) {
      new Notice("Choose a vault folder to sync in Fast Dropbox Sync settings.");
      return;
    }
    if (isIgnored(localFolder, this.app.vault.configDir)) {
      new Notice("The selected vault folder is excluded from sync.");
      return;
    }
    const syncFolder = this.app.vault.getFolderByPath(localFolder);
    if (!syncFolder) {
      new Notice(`The selected vault folder “${localFolder}” no longer exists.`);
      return;
    }
    if (!this.settings.accessToken || !this.settings.refreshToken) {
      new Notice("Connect Dropbox in Fast Dropbox Sync settings before syncing.");
      return;
    }

    this.syncing = true;
    this.setSyncStatus("Syncing…");
    this.refreshSettingTab();
    try {
      const client = new DropboxClient(async () => this.getValidAccessToken());
      await this.runSync(client, localFolder, syncFolder);
      this.setSyncStatus("Synced");
      new Notice("Dropbox sync complete.");
    } catch (error) {
      this.setSyncStatus("Sync error");
      const message = error instanceof Error ? error.message : String(error);
      console.error("Fast Dropbox Sync failed", error);
      new Notice(`Dropbox sync failed: ${message}`, 10000);
    } finally {
      this.syncing = false;
      this.refreshSettingTab();
    }
  }

  isSyncing(): boolean {
    return this.syncing;
  }

  refreshSettingTab(): void {
    this.settingTab?.refresh();
  }

  private async runSync(
    client: DropboxClient,
    localFolder: string,
    syncFolder: TFolder,
  ): Promise<void> {
    const remoteBase = cleanRemoteFolder(this.settings.remoteFolder);
    const configDir = this.app.vault.configDir;
    await client.ensureFolder(remoteBase ? `/${remoteBase}` : "");
    const initialCursor = this.settings.cursor || undefined;
    const remoteFiles = new Map<string, DropboxEntry>();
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
          size: 0,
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
        if (
          !relative ||
          !isWithinFolder(relative, localFolder) ||
          isIgnored(relative, configDir)
        ) {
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

    const localFiles = new Map<string, TFile>();
    for (const file of getFilesInFolder(syncFolder)) {
      const normalized = normalizePath(file.path);
      if (isIgnored(normalized, configDir)) continue;
      localFiles.set(pathKey(normalized), file);
    }

    const keys = new Set([...localFiles.keys(), ...remoteFiles.keys()]);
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
          state,
        );
      }

      processed++;
      if (processed % 10 === 0) {
        this.statusBar?.setText(`Syncing… ${processed}/${keys.size}`);
        await this.saveSettings();
      }
    }

    this.settings.cursor = latestCursor;
    await this.saveSettings();
  }

  private async reconcileFile(
    client: DropboxClient,
    local: TFile,
    remote: DropboxEntry,
    remoteBase: string,
    localFolder: string,
    key: string,
    state?: SyncedFileState,
  ): Promise<void> {
    if (!remote.rev || !remote.client_modified) {
      throw new Error(`Dropbox returned incomplete metadata for “${remote.path_display}”.`);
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
        local.stat.mtime,
      );
      return;
    }

    const remoteModifiedAt = Date.parse(remote.client_modified);
    if (!Number.isFinite(remoteModifiedAt)) {
      throw new Error(`Dropbox returned an invalid modification time for “${remote.path_display}”.`);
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
        local.stat.mtime,
      );
    }
  }

  private async uploadLocalFile(
    client: DropboxClient,
    local: TFile,
    remoteBase: string,
    key: string,
  ): Promise<void> {
    const remotePath = joinRemotePath(remoteBase, local.path);
    await client.ensureFolder(remoteParentPath(remotePath));
    const data = await this.app.vault.adapter.readBinary(local.path);
    const metadata = await client.upload(remotePath, data, local.stat.mtime);
    this.settings.files[key] = stateFromDropbox(metadata, local.stat.mtime, local.path);
  }

  private async downloadRemoteFile(
    client: DropboxClient,
    remote: DropboxEntry,
    remoteBase: string,
    localFolder: string,
    key: string,
    existingLocalPath?: string,
    expectedLocalMtime: number | null = null,
  ): Promise<void> {
    if (!remote.rev || !remote.client_modified) {
      throw new Error(`Dropbox returned incomplete metadata for “${remote.path_display}”.`);
    }
    const relative = relativeRemotePath(remote.path_display, remoteBase);
    if (
      !relative ||
      !isWithinFolder(relative, localFolder) ||
      isIgnored(relative, this.app.vault.configDir)
    ) {
      return;
    }
    const localPath = existingLocalPath ?? normalizePath(relative);
    const existing = this.app.vault.getAbstractFileByPath(localPath);
    if (existing && !(existing instanceof TFile)) {
      throw new Error(`Cannot download “${relative}”: a folder already exists at that path.`);
    }
    await ensureParentFolders(this.app, localPath);
    const data = await client.download(remote.path_display);
    const currentStat = await this.app.vault.adapter.stat(localPath);
    if (
      (expectedLocalMtime === null && currentStat) ||
      (expectedLocalMtime !== null &&
        (!currentStat || currentStat.mtime !== expectedLocalMtime))
    ) {
      throw new Error(`“${localPath}” changed during sync; nothing was overwritten. Run Sync now again.`);
    }
    await this.app.vault.adapter.writeBinary(localPath, data);
    const stat = await this.app.vault.adapter.stat(localPath);
    if (!stat) throw new Error(`Downloaded “${relative}” but could not read its file metadata.`);
    this.settings.files[key] = {
      remotePath: remote.path_display,
      remoteRev: remote.rev,
      remoteClientModified: remote.client_modified,
      localMtime: stat.mtime,
    };
  }

  private async getValidAccessToken(): Promise<string> {
    if (
      this.settings.accessToken &&
      Date.now() < this.settings.accessTokenExpiresAt - MAX_REFRESH_EARLY_MS
    ) {
      return this.settings.accessToken;
    }
    if (!this.settings.refreshToken) {
      throw new Error("Dropbox authorization expired. Reconnect in plugin settings.");
    }
    const token = await DropboxClient.refreshToken(
      this.settings.appKey.trim(),
      this.settings.refreshToken,
    );
    this.applyToken(token);
    await this.saveSettings();
    return this.settings.accessToken;
  }

  private applyToken(token: DropboxToken): void {
    this.settings.accessToken = token.access_token;
    this.settings.refreshToken = token.refresh_token ?? this.settings.refreshToken;
    this.settings.accessTokenExpiresAt = Date.now() + token.expires_in * 1000;
  }

  private setSyncStatus(text: string): void {
    this.statusBar?.setText(text);
  }
}

class FastDropboxSettingTab extends PluginSettingTab {
  constructor(app: App, private readonly plugin: FastDropboxSyncPlugin) {
    super(app, plugin);
  }

  override getSettingDefinitions(): SettingDefinitionItem[] {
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
              defaultValue: "",
            },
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
                let folder: string;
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
              },
            },
          },
          {
            name: "Dropbox connection",
            render: (setting) => {
              const connected = Boolean(this.plugin.settings.refreshToken);
              setting.setDesc(
                connected
                  ? "Connected. Tokens are stored in this plugin's data; protect your Obsidian profile."
                  : "Connect securely using Dropbox OAuth with PKCE. Choose App Folder access and enable the required file read/write scopes.",
              );
              setting.addButton((button) =>
                button
                  .setButtonText(connected ? "Reconnect" : "Connect")
                  .setCta()
                  .setDisabled(this.plugin.isSyncing())
                  .onClick(() => {
                    if (!this.plugin.settings.appKey) {
                      new Notice("Enter the Dropbox app key first.");
                      return;
                    }
                    void beginDropboxConnect(this.app, this.plugin);
                  }),
              );
              setting.addButton((button) =>
                button
                  .setButtonText("Disconnect")
                  .setDisabled(!connected || this.plugin.isSyncing())
                  .onClick(async () => {
                    try {
                      await this.plugin.disconnect();
                    } catch (error) {
                      const message = error instanceof Error ? error.message : String(error);
                      new Notice(`Could not save Dropbox settings: ${message}`, 10000);
                    }
                  }),
              );
            },
          },
          {
            name: "Dropbox subfolder",
            desc: "Path inside the Dropbox app folder. Leave blank to use its root.",
            control: {
              type: "text",
              key: "remoteFolder",
              placeholder: "/My Vault",
              defaultValue: "",
              disabled: () => this.plugin.isSyncing(),
            },
          },
          {
            name: "Overwrite behavior",
            desc: "When both copies changed, the newer modification time wins. Ties use Dropbox's copy.",
            control: {
              type: "dropdown",
              key: "overwriteStrategy",
              options: { newest: "Newest version wins" },
              defaultValue: "newest",
              disabled: () => this.plugin.isSyncing(),
            },
          },
          {
            name: "Manual sync",
            desc: "V1 syncs only when you press Sync now. Automatic sync is planned for a future version.",
            render: (setting) => {
              setting.addButton((button) =>
                button
                  .setButtonText(this.plugin.isSyncing() ? "Syncing…" : "Sync now")
                  .setCta()
                  .setDisabled(
                    this.plugin.isSyncing() ||
                      !this.plugin.settings.refreshToken ||
                      !this.plugin.settings.localFolder,
                  )
                  .onClick(() => void this.plugin.syncVault()),
              );
            },
          },
        ],
      },
    ];
  }

  override display(): void {
    this.renderLegacy();
  }

  refresh(): void {
    if (typeof this.update === "function") this.update();
    else this.renderLegacy();
  }

  override async setControlValue(key: string, value: unknown): Promise<void> {
    if (typeof value !== "string") {
      throw new Error(`Invalid value for setting “${key}”.`);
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

  private resetSyncState(): void {
    this.plugin.settings.cursor = "";
    this.plugin.settings.files = {};
  }

  private async saveLegacyControl(key: string, value: string): Promise<void> {
    try {
      await this.setControlValue(key, value);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      new Notice(`Could not save Fast Dropbox Sync settings: ${message}`, 10000);
    }
  }

  private renderLegacy(): void {
    const { containerEl } = this;
    containerEl.empty();
    new Setting(containerEl)
      .setName("Fast Dropbox Sync")
      .setDesc("V1 syncs only when you press Sync now. Automatic sync is planned for a future version.")
      .setHeading();

    new Setting(containerEl)
      .setName("Dropbox app key")
      .setDesc("The App key from your Dropbox developer app.")
      .addText((text) =>
        text
          .setPlaceholder("Enter your Dropbox app key")
          .setValue(this.plugin.settings.appKey)
          .onChange((value) => void this.saveLegacyControl("appKey", value)),
      );

    new Setting(containerEl)
      .setName("Vault folder to sync")
      .setDesc("Only this existing folder and its contents are inspected or synced.")
      .addText((text) =>
        text
          .setPlaceholder("Notes")
          .setValue(this.plugin.settings.localFolder)
          .setDisabled(this.plugin.isSyncing())
          .onChange((value) => void this.saveLegacyControl("localFolder", value)),
      );

    new Setting(containerEl)
      .setName("Dropbox connection")
      .setDesc(
        this.plugin.settings.refreshToken
          ? "Connected. Tokens are stored in this plugin's data; protect your Obsidian profile."
          : "Connect securely using Dropbox OAuth with PKCE. Choose App Folder access and enable the required file read/write scopes.",
      )
      .addButton((button) =>
        button
          .setButtonText(this.plugin.settings.refreshToken ? "Reconnect" : "Connect")
          .setCta()
          .setDisabled(this.plugin.isSyncing())
          .onClick(() => {
            if (!this.plugin.settings.appKey) {
              new Notice("Enter the Dropbox app key first.");
              return;
            }
            void beginDropboxConnect(this.app, this.plugin);
          }),
      )
      .addButton((button) =>
        button
          .setButtonText("Disconnect")
          .setDisabled(!this.plugin.settings.refreshToken || this.plugin.isSyncing())
          .onClick(async () => {
            try {
              await this.plugin.disconnect();
            } catch (error) {
              const message = error instanceof Error ? error.message : String(error);
              new Notice(`Could not save Dropbox settings: ${message}`, 10000);
            }
          }),
      );

    new Setting(containerEl)
      .setName("Dropbox subfolder")
      .setDesc("Path inside the Dropbox app folder. Leave blank to use its root.")
      .addText((text) =>
        text
          .setPlaceholder("/My Vault")
          .setValue(this.plugin.settings.remoteFolder)
          .setDisabled(this.plugin.isSyncing())
          .onChange((value) => void this.saveLegacyControl("remoteFolder", value)),
      );

    new Setting(containerEl)
      .setName("Overwrite behavior")
      .setDesc("When both copies changed, the newer modification time wins. Ties use Dropbox's copy.")
      .addDropdown((dropdown) =>
        dropdown
          .addOption("newest", "Newest version wins")
          .setValue(this.plugin.settings.overwriteStrategy)
          .setDisabled(this.plugin.isSyncing())
          .onChange((value) => void this.saveLegacyControl("overwriteStrategy", value)),
      );

    new Setting(containerEl)
      .setName("Manual sync")
      .setDesc("Compare the selected folder with Dropbox and transfer only changed files.")
      .addButton((button) => {
        button
          .setButtonText(this.plugin.isSyncing() ? "Syncing…" : "Sync now")
          .setCta()
          .setDisabled(
            this.plugin.isSyncing() ||
              !this.plugin.settings.refreshToken ||
              !this.plugin.settings.localFolder,
          )
          .onClick(() => {
            void this.plugin.syncVault().finally(() => this.refresh());
            this.refresh();
          });
      });
  }
}

class DropboxCodeModal extends Modal {
  private code = "";

  constructor(
    app: App,
    private readonly plugin: FastDropboxSyncPlugin,
    private readonly verifier: string,
  ) {
    super(app);
  }

  override onOpen(): void {
    const { contentEl } = this;
    contentEl.createEl("h2", { text: "Finish Dropbox connection" });
    contentEl.createEl("p", {
      text: "Approve access in the browser, copy the authorization code Dropbox displays, then paste it here.",
    });
    new Setting(contentEl).setName("Authorization code").addText((text) =>
      text
        .setPlaceholder("Paste Dropbox code")
        .onChange((value) => {
          this.code = value.trim();
        }),
    );
    new Setting(contentEl).addButton((button) =>
      button.setButtonText("Connect").setCta().onClick(async () => {
        if (!this.code) {
          new Notice("Paste the authorization code first.");
          return;
        }
        button.setDisabled(true);
        try {
          await this.plugin.connectWithCode(this.code, this.verifier);
          new Notice("Dropbox connected.");
          this.close();
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          new Notice(`Dropbox connection failed: ${message}`, 10000);
          button.setDisabled(false);
        }
      }),
    );
  }

  override onClose(): void {
    this.contentEl.empty();
  }
}

async function beginDropboxConnect(app: App, plugin: FastDropboxSyncPlugin): Promise<void> {
  try {
    const { verifier, challenge } = await createPkcePair();
    const params = new URLSearchParams({
      client_id: plugin.settings.appKey.trim(),
      response_type: "code",
      token_access_type: "offline",
      code_challenge: challenge,
      code_challenge_method: "S256",
      scope:
        "files.metadata.read files.metadata.write files.content.read files.content.write",
    });
    window.open(`https://www.dropbox.com/oauth2/authorize?${params.toString()}`);
    new DropboxCodeModal(app, plugin, verifier).open();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    new Notice(`Could not start Dropbox authorization: ${message}`, 10000);
  }
}

function stateFromDropbox(
  metadata: DropboxFile,
  localMtime: number,
  fallbackPath: string,
): SyncedFileState {
  return {
    remotePath: metadata.path_display || fallbackPath,
    remoteRev: metadata.rev,
    remoteClientModified: metadata.client_modified,
    localMtime,
  };
}

function cleanRemoteFolder(folder: string): string {
  const cleaned = folder
    .replace(/\\/g, "/")
    .split("/")
    .filter((part) => part && part !== ".")
    .join("/");
  if (cleaned.split("/").some((part) => part === "..")) {
    throw new Error("Dropbox subfolder cannot contain parent-directory segments.");
  }
  return cleaned;
}

function joinRemotePath(remoteBase: string, localPath: string): string {
  const path = [remoteBase, localPath.replace(/\\/g, "/")]
    .filter(Boolean)
    .join("/");
  if (path.split("/").some((part) => part === "..")) {
    throw new Error(`Unsafe path cannot be uploaded: “${localPath}”.`);
  }
  return `/${path}`;
}

function remoteParentPath(path: string): string {
  const lastSeparator = path.lastIndexOf("/");
  return lastSeparator > 0 ? path.slice(0, lastSeparator) : "";
}

function relativeRemotePath(remotePath: string, remoteBase: string): string {
  const normalized = remotePath.replace(/\\/g, "/").replace(/^\/+/, "");
  const prefix = remoteBase ? `${remoteBase}/` : "";
  if (remoteBase && normalized.toLowerCase() === remoteBase.toLowerCase()) return "";
  if (remoteBase && !normalized.toLowerCase().startsWith(prefix.toLowerCase())) return "";
  return normalizePath(remoteBase ? normalized.slice(prefix.length) : normalized);
}

function pathKey(path: string): string {
  return normalizePath(path).toLowerCase();
}

function cleanLocalFolder(folder: string): string {
  const cleaned = folder.trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  if (cleaned.split("/").some((part) => part === "..")) {
    throw new Error("Vault folder cannot contain parent-directory segments.");
  }
  return cleaned ? normalizePath(cleaned) : "";
}

function isWithinFolder(path: string, folder: string): boolean {
  const normalizedPath = normalizePath(path).replace(/^\/+/, "").toLowerCase();
  const normalizedFolder = cleanLocalFolder(folder).toLowerCase();
  return normalizedPath.startsWith(`${normalizedFolder}/`);
}

function isIgnored(path: string, configDir: string): boolean {
  const normalized = normalizePath(path).replace(/^\/+|\/+$/g, "");
  if (!normalized || normalized.split("/").some((part) => part === "..")) return true;

  const lowerPath = normalized.toLowerCase();
  return [configDir, ".trash", ".git"].some((folder) => {
    const root = cleanLocalFolder(folder).toLowerCase();
    return root && (lowerPath === root || lowerPath.startsWith(`${root}/`));
  });
}

function getFilesInFolder(folder: TFolder): TFile[] {
  const files: TFile[] = [];
  const pending = [folder];
  while (pending.length > 0) {
    const current = pending.pop();
    if (!current) continue;
    for (const child of current.children) {
      if (child instanceof TFile) files.push(child);
      else if (child instanceof TFolder) pending.push(child);
    }
  }
  return files;
}

async function ensureParentFolders(app: App, path: string): Promise<void> {
  const segments = normalizePath(path).split("/");
  segments.pop();
  let current = "";
  for (const segment of segments) {
    current = current ? `${current}/${segment}` : segment;
    const existing: TAbstractFile | null = app.vault.getAbstractFileByPath(current);
    if (!existing) await app.vault.createFolder(current);
  }
}
