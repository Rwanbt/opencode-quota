import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  parseClaudeAuthProfileCredentials,
  parseClaudeAuthProfileKey,
  parseClaudeOAuthRefreshResponse,
  resolveClaudeAuthProfileCredential,
  updateClaudeAuthProfileCredentialBlob,
} from "../src/lib/claude-auth-profile.js";

const tempDirs: string[] = [];

function createHome(): { home: string; dir: string; pin: string; lockDir: string } {
  const home = mkdtempSync(join(tmpdir(), "quota-claude-profile-"));
  tempDirs.push(home);
  const dir = join(home, ".claude-opencode-personal");
  mkdirSync(dir, { recursive: true });
  const accountUuid = "account-uuid";
  const organizationUuid = "organization-uuid";
  writeFileSync(
    join(dir, ".claude.json"),
    JSON.stringify({ oauthAccount: { accountUuid, organizationUuid } }),
  );
  const pin = createHash("sha256")
    .update(JSON.stringify([accountUuid, organizationUuid]))
    .digest("hex");
  return { home, dir, pin, lockDir: join(home, "locks") };
}

function writeCredentials(dir: string, credential: Record<string, unknown>): void {
  writeFileSync(join(dir, ".credentials.json"), JSON.stringify(credential));
}

function key(pin: string) {
  return { profileId: "personal", profileName: "Personnel", identity: pin };
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("Claude auth profile pointers", () => {
  it("parses only safe profile pointer keys", () => {
    expect(
      parseClaudeAuthProfileKey(
        JSON.stringify({
          claudeAccount: true,
          profileId: "personal",
          profileName: "Personnel",
          identity: "pin",
        }),
      ),
    ).toEqual({ profileId: "personal", profileName: "Personnel", identity: "pin" });
    for (const raw of [
      undefined,
      null,
      "not json",
      JSON.stringify({
        claudeAccount: false,
        profileId: "personal",
        profileName: "P",
        identity: "x",
      }),
      JSON.stringify({
        claudeAccount: true,
        profileId: "../escape",
        profileName: "P",
        identity: "x",
      }),
      JSON.stringify({
        claudeAccount: true,
        profileId: "a".repeat(49),
        profileName: "P",
        identity: "x",
      }),
      JSON.stringify({
        claudeAccount: true,
        profileId: "personal",
        profileName: " ",
        identity: "x",
      }),
      JSON.stringify({
        claudeAccount: true,
        profileId: "personal",
        profileName: "P",
        identity: "",
      }),
    ]) {
      expect(parseClaudeAuthProfileKey(raw)).toBeUndefined();
    }
  });

  it("parses wrapped and flat credential documents and preserves extras on update", () => {
    const wrapped = JSON.stringify({
      claudeAiOauth: {
        accessToken: "access",
        refreshToken: "refresh",
        expiresAt: 123456,
        subscriptionType: "pro",
      },
      mcpOAuth: { ignored: true },
    });
    expect(parseClaudeAuthProfileCredentials(wrapped)).toEqual({
      accessToken: "access",
      refreshToken: "refresh",
      expiresAt: 123456,
    });
    expect(
      parseClaudeAuthProfileCredentials(
        JSON.stringify({ accessToken: "a", refreshToken: "r", expiresAt: 42.9 }),
      ),
    ).toEqual({ accessToken: "a", refreshToken: "r", expiresAt: 42 });
    expect(parseClaudeAuthProfileCredentials("{")).toBeUndefined();
    expect(
      parseClaudeAuthProfileCredentials(JSON.stringify({ mcpOAuth: { token: "x" } })),
    ).toBeUndefined();
    expect(
      parseClaudeAuthProfileCredentials(JSON.stringify({ accessToken: "a", refreshToken: "r" })),
    ).toBeUndefined();

    const updated = updateClaudeAuthProfileCredentialBlob(wrapped, {
      accessToken: "next-access",
      refreshToken: "next-refresh",
      expiresAt: 999,
    });
    expect(updated).toBeDefined();
    expect(JSON.parse(updated!)).toEqual({
      claudeAiOauth: {
        accessToken: "next-access",
        refreshToken: "next-refresh",
        expiresAt: 999,
        subscriptionType: "pro",
      },
      mcpOAuth: { ignored: true },
    });
    expect(
      updateClaudeAuthProfileCredentialBlob("[]", {
        accessToken: "a",
        refreshToken: "r",
        expiresAt: 1,
      }),
    ).toBeUndefined();
  });

  it("parses OAuth refresh responses with expires_at or expires_in", () => {
    const now = 1_000_000;
    expect(
      parseClaudeOAuthRefreshResponse(
        JSON.stringify({
          access_token: "fresh",
          refresh_token: "rotated",
          expires_at: now + 5_000_000,
        }),
        "old",
        now,
      ),
    ).toEqual({ accessToken: "fresh", refreshToken: "rotated", expiresAt: now + 5_000_000 });
    expect(
      parseClaudeOAuthRefreshResponse(
        JSON.stringify({ access_token: "fresh", expires_in: 3600 }),
        "old",
        now,
      ),
    ).toEqual({ accessToken: "fresh", refreshToken: "old", expiresAt: now + 3_600_000 });
    expect(parseClaudeOAuthRefreshResponse("{}", "old", now)).toBeUndefined();
  });

  it("reads a valid unexpired profile without calling the network", async () => {
    const { home, dir, pin, lockDir } = createHome();
    const expiresAt = 5_000_000;
    writeCredentials(dir, {
      claudeAiOauth: { accessToken: "valid-access", refreshToken: "valid-refresh", expiresAt },
    });
    const fetchFn = vi.fn();
    await expect(
      resolveClaudeAuthProfileCredential(key(pin), {
        homeDir: home,
        platform: "linux",
        lockDir,
        now: () => 1_000,
        fetchFn: fetchFn as never,
      }),
    ).resolves.toEqual({
      accessToken: "valid-access",
      refreshToken: "valid-refresh",
      expiresAt,
    });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("rejects a profile whose account pin no longer matches", async () => {
    const { home, dir, lockDir } = createHome();
    writeCredentials(dir, {
      claudeAiOauth: { accessToken: "other-account", refreshToken: "r", expiresAt: 5_000_000 },
    });
    const fetchFn = vi.fn();
    await expect(
      resolveClaudeAuthProfileCredential(key("stale-pin"), {
        homeDir: home,
        platform: "linux",
        lockDir,
        now: () => 1_000,
        fetchFn: fetchFn as never,
      }),
    ).rejects.toThrow(/sign-in required/);
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("refreshes an expired token and writes the rotated credentials back", async () => {
    const { home, dir, pin, lockDir } = createHome();
    const now = 1_000_000;
    writeCredentials(dir, {
      claudeAiOauth: {
        accessToken: "old-access",
        refreshToken: "old-refresh",
        expiresAt: now - 1,
        subscriptionType: "pro",
        scopes: ["user:inference"],
      },
    });
    let request: { url: string; init?: RequestInit } | undefined;
    const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      request = { url: String(input), init };
      return new Response(
        JSON.stringify({
          access_token: "new-access",
          refresh_token: "new-refresh",
          expires_in: 3600,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });
    const credential = await resolveClaudeAuthProfileCredential(key(pin), {
      homeDir: home,
      platform: "linux",
      lockDir,
      now: () => now,
      fetchFn: fetchFn as never,
    });
    expect(credential).toEqual({
      accessToken: "new-access",
      refreshToken: "new-refresh",
      expiresAt: now + 3_600_000,
    });
    expect(request?.url).toBe("https://claude.ai/v1/oauth/token");
    expect(request?.init?.method).toBe("POST");
    const headers = new Headers(request?.init?.headers);
    expect(headers.get("content-type")).toBe("application/x-www-form-urlencoded");
    expect(headers.get("user-agent")).toMatch(/^claude-cli\//);
    const body = new URLSearchParams(String(request?.init?.body));
    expect(body.get("grant_type")).toBe("refresh_token");
    expect(body.get("client_id")).toBe("9d1c250a-e61b-44d9-88ed-5944d1962f5e");
    expect(body.get("refresh_token")).toBe("old-refresh");
    const stored = JSON.parse(readFileSync(join(dir, ".credentials.json"), "utf8"));
    expect(stored).toEqual({
      claudeAiOauth: {
        accessToken: "new-access",
        refreshToken: "new-refresh",
        expiresAt: now + 3_600_000,
        subscriptionType: "pro",
        scopes: ["user:inference"],
      },
    });
    expect(readdirSync(lockDir)).toEqual([]);
  });

  it("classifies refresh failures and leaves stored credentials untouched", async () => {
    for (const [status, pattern] of [
      [400, /sign-in required/],
      [401, /sign-in required/],
      [503, /HTTP 503/],
    ] as const) {
      const { home, dir, pin, lockDir } = createHome();
      const now = 1_000_000;
      const original = {
        claudeAiOauth: { accessToken: "old", refreshToken: "old-refresh", expiresAt: now - 1 },
      };
      writeCredentials(dir, original);
      const fetchFn = vi.fn(async () => new Response("{}", { status }));
      await expect(
        resolveClaudeAuthProfileCredential(key(pin), {
          homeDir: home,
          platform: "linux",
          lockDir,
          now: () => now,
          fetchFn: fetchFn as never,
        }),
      ).rejects.toThrow(pattern);
      expect(JSON.parse(readFileSync(join(dir, ".credentials.json"), "utf8"))).toEqual(original);
      expect(readdirSync(lockDir)).toEqual([]);
    }
  });

  it("adopts a token written by another process while waiting for the refresh lock", async () => {
    const { home, dir, pin, lockDir } = createHome();
    const now = 1_000_000;
    writeCredentials(dir, {
      claudeAiOauth: { accessToken: "old-access", refreshToken: "old-refresh", expiresAt: now - 1 },
    });
    mkdirSync(lockDir, { recursive: true });
    const source = `file:${createHash("sha256").update(dir).digest("hex")}`;
    const lockPath = join(
      lockDir,
      `claude-auth-refresh-${createHash("sha256").update(source).digest("hex").slice(0, 16)}.lock`,
    );
    writeFileSync(lockPath, JSON.stringify({ pid: 1, ts: now }));
    const fetchFn = vi.fn();
    setTimeout(() => {
      writeCredentials(dir, {
        claudeAiOauth: {
          accessToken: "adopted-access",
          refreshToken: "adopted-refresh",
          expiresAt: now + 3_600_000,
        },
      });
    }, 50);
    await expect(
      resolveClaudeAuthProfileCredential(key(pin), {
        homeDir: home,
        platform: "linux",
        lockDir,
        now: () => now,
        fetchFn: fetchFn as never,
      }),
    ).resolves.toMatchObject({ accessToken: "adopted-access" });
    expect(fetchFn).not.toHaveBeenCalled();
  });
});
