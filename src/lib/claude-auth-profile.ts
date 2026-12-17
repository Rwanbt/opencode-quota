/**
 * Claude Code subscription profiles managed by opencode-claude-auth-v2.
 *
 * The plugin's browser sign-in commands store a small key-shaped pointer in
 * OpenCode (profile id/name + account pin) while the real OAuth tokens live in
 * the profile's isolated Claude directory. Quota reading needs the token, so
 * resolve the pointer, verify the account pin, and refresh an expired token
 * through Anthropic's OAuth endpoint with the same cross-process lock and
 * compare-and-swap write-back the plugin uses.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fetchWithTimeout } from "./http.js";

const PROFILE_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,47}$/u;
const PROFILE_DIR_PREFIX = ".claude-opencode-";
const CLAUDE_CREDENTIALS_SERVICE = "Claude Code-credentials";
const OAUTH_TOKEN_URL = "https://claude.ai/v1/oauth/token";
const OAUTH_CLIENT_ID = "9d1c250a-e61b-44d9-88ed-5944d1962f5e";
const OAUTH_TIMEOUT_MS = 15_000;
const REFRESH_WINDOW_MS = 60_000;
const DEFAULT_CLAUDE_CLI_VERSION = "2.1.280";
const DEFAULT_LOCK_TTL_MS = 20_000;
const LOCK_WAIT_MS = 5_000;
const LOCK_POLL_MS = 250;

export type ClaudeAuthProfileKey = Readonly<{
  profileId: string;
  profileName: string;
  identity: string;
}>;

export type ClaudeAuthProfileCredential = Readonly<{
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
}>;

export type ClaudeAuthProfileOptions = {
  platform?: NodeJS.Platform;
  homeDir?: string;
  now?: () => number;
  fetchFn?: typeof fetch;
  lockDir?: string;
};

type ProfileStore =
  | { kind: "file"; path: string; source: string }
  | { kind: "keychain"; service: string; source: string };

type StoreRead = { raw: string; store: ProfileStore };
type LockHandle = { release(): void };

function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

/** Parse the JSON pointer opencode-claude-auth-v2 stores in key credentials. */
export function parseClaudeAuthProfileKey(raw: unknown): ClaudeAuthProfileKey | undefined {
  if (typeof raw !== "string" || !raw.trim()) return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
  const record = parsed as Record<string, unknown>;
  if (record.claudeAccount !== true) return;
  if (typeof record.profileId !== "string" || !PROFILE_ID_PATTERN.test(record.profileId)) return;
  if (typeof record.profileName !== "string" || !record.profileName.trim()) return;
  if (typeof record.identity !== "string" || !record.identity) return;
  return {
    profileId: record.profileId,
    profileName: record.profileName,
    identity: record.identity,
  };
}

/** Parse a Claude Code credentials document (wrapped or flat OAuth fields). */
export function parseClaudeAuthProfileCredentials(
  raw: string,
): ClaudeAuthProfileCredential | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
  const record = parsed as Record<string, unknown>;
  const wrapped = record.claudeAiOauth;
  const data =
    wrapped && typeof wrapped === "object" && !Array.isArray(wrapped)
      ? (wrapped as Record<string, unknown>)
      : record;
  if (record.mcpOAuth && !data.accessToken) return;
  if (
    typeof data.accessToken !== "string" ||
    typeof data.refreshToken !== "string" ||
    typeof data.expiresAt !== "number" ||
    !Number.isFinite(data.expiresAt)
  ) {
    return;
  }
  return {
    accessToken: data.accessToken,
    refreshToken: data.refreshToken,
    expiresAt: Math.trunc(data.expiresAt),
  };
}

/** Update only OAuth fields in a Claude credentials document, preserving extras. */
export function updateClaudeAuthProfileCredentialBlob(
  existingJson: string,
  credential: ClaudeAuthProfileCredential,
): string | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(existingJson);
  } catch {
    return;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
  const record = parsed as Record<string, unknown>;
  const wrapped = record.claudeAiOauth;
  const target =
    wrapped && typeof wrapped === "object" && !Array.isArray(wrapped)
      ? (wrapped as Record<string, unknown>)
      : record;
  target.accessToken = credential.accessToken;
  target.refreshToken = credential.refreshToken;
  target.expiresAt = credential.expiresAt;
  return JSON.stringify(parsed);
}

/** Parse Anthropic's OAuth refresh response, falling back to the prior refresh token. */
export function parseClaudeOAuthRefreshResponse(
  raw: string,
  currentRefreshToken: string,
  now = Date.now(),
): ClaudeAuthProfileCredential | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
  const record = parsed as Record<string, unknown>;
  if (typeof record.access_token !== "string" || !record.access_token.trim()) return;
  const expiresAt =
    typeof record.expires_at === "number" &&
    Number.isFinite(record.expires_at) &&
    record.expires_at > now
      ? Math.trunc(record.expires_at)
      : Math.trunc(
          now +
            (typeof record.expires_in === "number" && Number.isFinite(record.expires_in)
              ? record.expires_in
              : 36_000) *
              1_000,
        );
  return {
    accessToken: record.access_token,
    refreshToken:
      typeof record.refresh_token === "string" && record.refresh_token.trim()
        ? record.refresh_token
        : currentRefreshToken,
    expiresAt,
  };
}

function profileDirectory(profileId: string, homeDir: string): string {
  return join(homeDir, PROFILE_DIR_PREFIX + profileId);
}

function hasMatchingIdentity(dir: string, expected: string): boolean {
  let raw: string;
  try {
    raw = readFileSync(join(dir, ".claude.json"), "utf8");
  } catch {
    return false;
  }
  try {
    const parsed = JSON.parse(raw) as {
      oauthAccount?: { accountUuid?: unknown; organizationUuid?: unknown };
    };
    const account = parsed.oauthAccount;
    if (typeof account?.accountUuid !== "string" || typeof account.organizationUuid !== "string") {
      return false;
    }
    const pin = createHash("sha256")
      .update(JSON.stringify([account.accountUuid, account.organizationUuid]))
      .digest("hex");
    return pin === expected;
  } catch {
    return false;
  }
}

function profileStores(dir: string, platform: NodeJS.Platform): ProfileStore[] {
  const dirHash = sha256Hex(dir);
  const fileStore: ProfileStore = {
    kind: "file",
    path: join(dir, ".credentials.json"),
    source: `file:${dirHash}`,
  };
  const suffix = dirHash.slice(0, 8);
  const keychainStore: ProfileStore = {
    kind: "keychain",
    service: `${CLAUDE_CREDENTIALS_SERVICE}-${suffix}`,
    source: `${CLAUDE_CREDENTIALS_SERVICE}-${suffix}`,
  };
  return platform === "darwin" ? [keychainStore, fileStore] : [fileStore];
}

function readStoreRaw(store: ProfileStore): string | undefined {
  if (store.kind === "file") {
    try {
      return readFileSync(store.path, "utf8");
    } catch {
      return;
    }
  }
  try {
    return execFileSync("/usr/bin/security", ["find-generic-password", "-s", store.service, "-w"], {
      timeout: 2000,
      encoding: "utf8",
      stdio: ["pipe", "pipe", "pipe"],
    }).trim();
  } catch {
    return;
  }
}

function readFirstStore(stores: readonly ProfileStore[]): StoreRead | undefined {
  for (const store of stores) {
    const raw = readStoreRaw(store);
    if (raw !== undefined) return { raw, store };
  }
  return;
}

function writeStoreRaw(store: ProfileStore, raw: string): boolean {
  if (store.kind === "file") {
    try {
      writeFileSync(store.path, raw, { encoding: "utf8", mode: 0o600 });
      if (process.platform !== "win32") chmodSync(store.path, 0o600);
      return true;
    } catch {
      return false;
    }
  }
  if (process.platform !== "darwin") return false;
  try {
    let accountName = store.service;
    try {
      const info = execFileSync(
        "/usr/bin/security",
        ["find-generic-password", "-s", store.service],
        {
          timeout: 2000,
          encoding: "utf8",
          stdio: ["pipe", "pipe", "pipe"],
        },
      );
      const match = /"acct"<blob>="([^"]*)"/.exec(info);
      if (match) accountName = match[1]!;
    } catch {
      // Fall back to the service name when the account attribute is unavailable.
    }
    execFileSync(
      "/usr/bin/security",
      ["add-generic-password", "-s", store.service, "-a", accountName, "-w", raw, "-U"],
      { timeout: 2000, stdio: "ignore" },
    );
    return true;
  } catch {
    return false;
  }
}

function lockDirectory(options: ClaudeAuthProfileOptions): string {
  return (
    options.lockDir ??
    process.env.OPENCODE_CLAUDE_AUTH_REFRESH_LOCK_DIR ??
    join(options.homeDir ?? homedir(), ".local", "share", "opencode")
  );
}

function lockTtlMs(): number {
  const raw = process.env.OPENCODE_CLAUDE_AUTH_REFRESH_LOCK_TTL_MS;
  const parsed = raw ? Number.parseInt(raw, 10) : Number.NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_LOCK_TTL_MS;
}

function acquireProfileRefreshLock(
  source: string,
  options: ClaudeAuthProfileOptions,
): LockHandle | undefined {
  const dir = lockDirectory(options);
  const path = join(dir, `claude-auth-refresh-${sha256Hex(source).slice(0, 16)}.lock`);
  try {
    mkdirSync(dir, { recursive: true });
  } catch {
    // Best effort: openSync below decides whether locking is available.
  }
  const noop: LockHandle = { release() {} };
  for (let attempt = 0; attempt < 2; attempt += 1) {
    let fd: number;
    try {
      fd = openSync(path, "wx", 0o600);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") return noop;
      let stale = false;
      try {
        stale = Date.now() - statSync(path).mtimeMs > lockTtlMs();
      } catch {
        stale = true;
      }
      if (stale) {
        try {
          unlinkSync(path);
        } catch {
          // Another process already removed the stale lock.
        }
        continue;
      }
      return;
    }
    try {
      writeSync(fd, JSON.stringify({ pid: process.pid, ts: Date.now() }));
    } catch {
      // The lock is held even if its diagnostic payload cannot be written.
    }
    return {
      release() {
        try {
          closeSync(fd);
        } catch {
          // Already closed.
        }
        try {
          unlinkSync(path);
        } catch {
          // Already removed by a stale takeover.
        }
      },
    };
  }
  return;
}

function claudeCliUserAgent(): string {
  return (
    process.env.ANTHROPIC_USER_AGENT ??
    `claude-cli/${process.env.ANTHROPIC_CLI_VERSION ?? DEFAULT_CLAUDE_CLI_VERSION} (external, sdk-cli)`
  );
}

async function refreshProfileCredential(
  refreshToken: string,
  options: ClaudeAuthProfileOptions,
): Promise<ClaudeAuthProfileCredential> {
  const now = options.now ?? Date.now;
  const body = new URLSearchParams({
    grant_type: "refresh_token",
    client_id: OAUTH_CLIENT_ID,
    refresh_token: refreshToken,
  }).toString();
  return await fetchWithTimeout(OAUTH_TOKEN_URL, {
    request: {
      method: "POST",
      redirect: "error",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        "User-Agent": claudeCliUserAgent(),
      },
      body,
    },
    timeoutMs: OAUTH_TIMEOUT_MS,
    fetchFn: options.fetchFn,
    consume: async (response) => {
      if (!response.ok) {
        if (response.status >= 400 && response.status < 404) {
          throw new Error(`Claude profile sign-in required (HTTP ${response.status})`);
        }
        throw new Error(`Claude profile refresh failed (HTTP ${response.status})`);
      }
      const parsed = parseClaudeOAuthRefreshResponse(await response.text(), refreshToken, now());
      if (!parsed) throw new Error("Claude profile refresh failed: invalid response");
      return parsed;
    },
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForAdoptedCredential(
  stores: readonly ProfileStore[],
  oldAccessToken: string,
  now: () => number,
): Promise<ClaudeAuthProfileCredential | undefined> {
  const deadline = Date.now() + LOCK_WAIT_MS;
  while (Date.now() < deadline) {
    const read = readFirstStore(stores);
    const credential = read ? parseClaudeAuthProfileCredentials(read.raw) : undefined;
    if (
      credential &&
      credential.accessToken !== oldAccessToken &&
      credential.expiresAt > now() + REFRESH_WINDOW_MS
    ) {
      return credential;
    }
    await sleep(LOCK_POLL_MS);
  }
  return;
}

/** Resolve the OAuth token for an opencode-claude-auth-v2 profile pointer. */
export async function resolveClaudeAuthProfileCredential(
  key: ClaudeAuthProfileKey,
  options: ClaudeAuthProfileOptions = {},
): Promise<ClaudeAuthProfileCredential> {
  const platform = options.platform ?? process.platform;
  const homeDir = options.homeDir ?? homedir();
  const now = options.now ?? Date.now;
  const dir = profileDirectory(key.profileId, homeDir);
  if (!hasMatchingIdentity(dir, key.identity)) {
    throw new Error("Claude profile sign-in required: account identity changed");
  }
  const stores = profileStores(dir, platform);
  const read = readFirstStore(stores);
  if (!read) throw new Error("Claude profile sign-in required: credentials not found");
  const initial = parseClaudeAuthProfileCredentials(read.raw);
  if (!initial) throw new Error("Claude profile sign-in required: credentials unreadable");
  if (initial.expiresAt > now() + REFRESH_WINDOW_MS) return initial;

  const lock = acquireProfileRefreshLock(read.store.source, options);
  if (!lock) {
    const adopted = await waitForAdoptedCredential(stores, initial.accessToken, now);
    if (adopted) return adopted;
    throw new Error("Claude profile refresh timed out: another sign-in refresh is in progress");
  }
  try {
    const latestRead = readFirstStore(stores) ?? read;
    const latest = parseClaudeAuthProfileCredentials(latestRead.raw);
    if (latest && latest.expiresAt > now() + REFRESH_WINDOW_MS) return latest;
    const base = latest ?? initial;
    const refreshed = await refreshProfileCredential(base.refreshToken, options);

    const currentRaw = readStoreRaw(latestRead.store);
    const current = currentRaw ? parseClaudeAuthProfileCredentials(currentRaw) : undefined;
    if (currentRaw && current?.accessToken === base.accessToken) {
      const updated = updateClaudeAuthProfileCredentialBlob(currentRaw, refreshed);
      if (updated) writeStoreRaw(latestRead.store, updated);
      return refreshed;
    }
    if (
      current &&
      current.accessToken !== base.accessToken &&
      current.expiresAt > now() + REFRESH_WINDOW_MS
    ) {
      return current;
    }
    return refreshed;
  } finally {
    lock.release();
  }
}
