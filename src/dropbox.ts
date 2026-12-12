import { requestUrl } from "obsidian";

const API_BASE = "https://api.dropboxapi.com/2";
const CONTENT_BASE = "https://content.dropboxapi.com/2";
const TOKEN_URL = "https://api.dropbox.com/oauth2/token";
const MAX_UPLOAD_BYTES = 150 * 1024 * 1024;

export interface DropboxToken {
  access_token: string;
  refresh_token?: string;
  expires_in: number;
}

export interface DropboxFile {
  ".tag": "file";
  name: string;
  path_display: string;
  path_lower: string;
  rev: string;
  client_modified: string;
  server_modified: string;
  size: number;
}

export interface DropboxEntry {
  ".tag": "file" | "deleted" | "folder";
  path_display: string;
  path_lower: string;
  name: string;
  rev?: string;
  client_modified?: string;
  server_modified?: string;
  size?: number;
}

interface DropboxListResponse {
  entries: DropboxEntry[];
  cursor: string;
  has_more: boolean;
}

export class DropboxCursorResetError extends Error {
  constructor() {
    super("Dropbox sync cursor expired; a full remote listing is required.");
    this.name = "DropboxCursorResetError";
  }
}

export class DropboxPathNotFoundError extends Error {
  constructor() {
    super("Dropbox path was not found.");
    this.name = "DropboxPathNotFoundError";
  }
}

export class DropboxClient {
  private readonly knownFolders = new Set<string>();

  constructor(private readonly getToken: () => Promise<string>) {}

  static async exchangeCode(
    clientId: string,
    code: string,
    verifier: string,
  ): Promise<DropboxToken> {
    const body = new URLSearchParams({
      code,
      grant_type: "authorization_code",
      client_id: clientId,
      code_verifier: verifier,
    });
    const response = await requestUrl({
      url: TOKEN_URL,
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: body.toString(),
      throw: false,
    });
    if (response.status < 200 || response.status >= 300) {
      throw new Error(readDropboxError(response.text, response.status));
    }
    return response.json as DropboxToken;
  }

  static async refreshToken(clientId: string, refreshToken: string): Promise<DropboxToken> {
    const body = new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: refreshToken,
      client_id: clientId,
    });
    const response = await requestUrl({
      url: TOKEN_URL,
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: body.toString(),
      throw: false,
    });
    if (response.status < 200 || response.status >= 300) {
      throw new Error(readDropboxError(response.text, response.status));
    }
    return response.json as DropboxToken;
  }

  async listFolder(path: string, cursor?: string): Promise<DropboxListResponse> {
    if (cursor) {
      return this.callJson<DropboxListResponse>(
        `${API_BASE}/files/list_folder/continue`,
        { cursor },
      );
    }
    return this.callJson<DropboxListResponse>(`${API_BASE}/files/list_folder`, {
      path,
      recursive: true,
      include_deleted: true,
      include_non_downloadable_files: false,
    });
  }

  rememberFolder(path: string): void {
    const segments = path.split("/").filter(Boolean);
    let current = "";
    for (const segment of segments) {
      current += `/${segment}`;
      this.knownFolders.add(current.toLowerCase());
    }
  }

  async ensureFolder(path: string): Promise<void> {
    const segments = path.split("/").filter(Boolean);
    let current = "";
    for (const segment of segments) {
      current += `/${segment}`;
      const key = current.toLowerCase();
      if (this.knownFolders.has(key)) continue;

      try {
        const metadata = await this.callJson<{ ".tag": string }>(
          `${API_BASE}/files/get_metadata`,
          { path: current },
        );
        if (metadata[".tag"] !== "folder") {
          throw new Error(`Dropbox path “${current}” exists but is not a folder.`);
        }
      } catch (error) {
        if (!(error instanceof DropboxPathNotFoundError)) throw error;
        await this.callJson(`${API_BASE}/files/create_folder_v2`, {
          path: current,
          autorename: false,
        });
      }
      this.knownFolders.add(key);
    }
  }

  async download(path: string): Promise<ArrayBuffer> {
    const token = await this.getToken();
    const response = await requestUrl({
      url: `${CONTENT_BASE}/files/download`,
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Dropbox-API-Arg": JSON.stringify({ path }),
      },
      throw: false,
    });
    if (response.status < 200 || response.status >= 300) {
      throw new Error(readDropboxError(response.text, response.status));
    }
    return response.arrayBuffer;
  }

  async upload(path: string, data: ArrayBuffer, clientModified: number): Promise<DropboxFile> {
    if (data.byteLength > MAX_UPLOAD_BYTES) {
      throw new Error(
        `“${path}” is larger than Dropbox's 150 MB single-upload limit. Large-file upload sessions are not supported in v1.`,
      );
    }
    const token = await this.getToken();
    const response = await requestUrl({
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
          client_modified: new Date(clientModified).toISOString(),
        }),
      },
      body: data,
      throw: false,
    });
    if (response.status < 200 || response.status >= 300) {
      throw new Error(readDropboxError(response.text, response.status));
    }
    return response.json as DropboxFile;
  }

  private async callJson<T>(url: string, body: unknown): Promise<T> {
    const token = await this.getToken();
    const response = await requestUrl({
      url,
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
      throw: false,
    });
    if (response.status < 200 || response.status >= 300) {
      if (
        response.status === 409 &&
        url.endsWith("/files/list_folder/continue") &&
        isCursorReset(response.text)
      ) {
        throw new DropboxCursorResetError();
      }
      if (response.status === 409 && isPathNotFound(response.text)) {
        throw new DropboxPathNotFoundError();
      }
      throw new Error(readDropboxError(response.text, response.status));
    }
    return response.json as T;
  }
}

function isCursorReset(body: string): boolean {
  try {
    const parsed = JSON.parse(body) as { error?: { ".tag"?: string } };
    return parsed.error?.[".tag"] === "reset";
  } catch {
    return false;
  }
}

function isPathNotFound(body: string): boolean {
  try {
    const parsed = JSON.parse(body) as {
      error_summary?: string;
      error?: { path?: { ".tag"?: string } };
    };
    return (
      parsed.error?.path?.[".tag"] === "not_found" ||
      parsed.error_summary?.includes("path/not_found") === true
    );
  } catch {
    return false;
  }
}

export function readDropboxError(body: string, status: number): string {
  let detail = body;
  try {
    const parsed = JSON.parse(body) as { error_summary?: string };
    detail = parsed.error_summary ?? body;
  } catch {
    // Keep the response body when Dropbox returns a non-JSON error.
  }
  if (status === 401) {
    return "Dropbox authorization expired or was revoked. Reconnect in plugin settings.";
  }
  if (status === 429) {
    return "Dropbox rate limit reached. Wait briefly, then try Sync now again.";
  }
  return `Dropbox request failed (${status}): ${detail || "No details returned."}`;
}

export async function createPkcePair(): Promise<{ verifier: string; challenge: string }> {
  const randomBytes = crypto.getRandomValues(new Uint8Array(64));
  const verifier = toBase64Url(randomBytes);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return { verifier, challenge: toBase64Url(new Uint8Array(digest)) };
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
