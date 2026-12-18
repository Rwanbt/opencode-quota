import { describe, expect, it, vi } from "vitest";
import type { QuotaProvider } from "../src/lib/entries.js";
import { discoverGuiAccounts, namePanel } from "../src/lib/gui-accounts.js";
import { toGuiQuotaSnapshot } from "../src/lib/gui-snapshot.js";
import { anthropicProvider } from "../src/providers/anthropic.js";
import { createFakeIntegration } from "./helpers/fake-integration.js";

function fixture() {
  const credentials = ["east", "west", "west", "unknown"].map((integrationId, i) => ({
    integrationId,
    id: `cred_private_${i}`,
    label: `Team ${i}`,
    registered: true,
    method: "oauth" as const,
    value: { type: "oauth", access: `private-token-${i}`, methodID: "future-login" },
  }));
  const integration = createFakeIntegration(credentials);
  const method = { type: "oauth", id: "future-login", label: "Sign in" };
  const models = ["east", "west", "unknown"].map((id) => ({
    id: `model-${id}`,
    integrationID: id,
    name: id,
    canonical: id === "unknown" ? "other" : "anthropic",
    package: "test",
  }));
  const catalog = {
    provider: { list: async () => ({ data: models }) },
    integration: {
      ...integration,
      list: async () => ({
        data: [
          { id: "anthropic", name: "Base", methods: [method], connections: [] },
          ...(await integration.list()).data.map((i) => ({ ...i, methods: [method] })),
        ],
      }),
    },
  };
  const fetch = vi.fn(async () => ({ entries: [], errors: [], attempted: true }));
  const adapter: QuotaProvider = {
    id: "anthropic",
    guiOAuth: true,
    fetch,
    isAvailable: async () => true,
  };
  const discover = (enabled: string[] | "auto" = "auto") =>
    discoverGuiAccounts(catalog as never, [adapter], enabled);
  return { credentials, integration, discover, fetch };
}

describe("OpenCode integration discovery", () => {
  it("binds arbitrary ids to a compatible method without resolving unrelated credentials", async () => {
    const { discover, fetch, integration, credentials } = fixture();
    const { accounts, providers } = await discover();
    expect(accounts).toHaveLength(4);
    expect(integration.connection.resolve).not.toHaveBeenCalled();
    const bound = providers.filter((p) => p.id !== "anthropic");
    expect(new Set(bound.map((p) => p.id)).size).toBe(3);
    for (const provider of bound) await provider.fetch({} as never);
    expect(fetch.mock.calls.map((args) => (args as any)[0].guiCredential.id)).toEqual(
      credentials.slice(0, 3).map((c) => c.id),
    );
    expect(accounts[3].bound).toBeUndefined();
    expect(integration.connection.resolve).toHaveBeenCalledTimes(3);
    credentials[0].value.methodID = "different";
    expect((await bound[0].fetch({} as never)).errors).toHaveLength(1);
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it("keeps labels attached across reordering and rename, without changing anonymous exports", async () => {
    const { discover, credentials } = fixture();
    const before = await discover();
    const id = before.accounts[1].bound!;
    credentials[1].label = "Renamed";
    credentials.reverse();
    const { accounts } = await discover();
    const raw = {
      exportedAt: 100,
      cacheAgeSeconds: 0,
      providers: {
        [id]: {
          status: "ok",
          fetchedAt: 99,
          entries: [
            {
              renderType: "percent",
              percentRemaining: 70,
              sourceId: "cred_private_1",
              authority: "provider_reported",
              resultType: "quota",
            },
          ],
        },
      },
    } as never;
    const snapshot = toGuiQuotaSnapshot(raw);
    expect(JSON.stringify(snapshot)).not.toMatch(/Renamed|cred_private|private-token/);
    namePanel(snapshot, raw, accounts);
    expect(snapshot.providers[id].windows[0].display).toEqual({
      name: "west · Renamed",
      providers: ["west", "model-west"],
      active: false,
    });
    expect(snapshot.unmeasured).toHaveLength(3);
    expect(JSON.stringify(snapshot)).not.toMatch(/cred_private|private-token/);
    credentials.splice(2, 1);
    expect((await discover()).accounts.some((a) => a.bound === id)).toBe(false);
  });

  it("honors explicit provider filters and associates grouped rows by credential, not position", async () => {
    const { discover } = fixture();
    const { accounts } = await discover(["other"]);
    expect(accounts.every((a) => !a.bound)).toBe(true);
    const raw = {
      exportedAt: 100,
      cacheAgeSeconds: 0,
      providers: {
        example: {
          status: "ok",
          fetchedAt: 100,
          entries: [2, 1].map((n) => ({
            renderType: "percent",
            percentRemaining: 30,
            sourceId: `cred_private_${n}`,
          })),
        },
      },
    } as never;
    const snapshot = toGuiQuotaSnapshot(raw);
    namePanel(snapshot, raw, accounts);
    expect(snapshot.providers.example.windows.map((w) => w.display?.name)).toEqual([
      "west · Team 2",
      "west · Team 1",
    ]);
  });

  it("binds key-shaped profile pointers through the adapter resolver", async () => {
    const pointer = JSON.stringify({
      claudeAccount: true,
      profileId: "personal",
      profileName: "Personnel",
      identity: "pin",
    });
    const credentials = [
      {
        integrationId: "anthropic",
        id: "cred_profile_0",
        label: "Anthropic - Perso",
        registered: true,
        method: "key" as const,
        value: { type: "key", key: pointer },
      },
    ];
    const integration = createFakeIntegration(credentials);
    const catalog = {
      provider: {
        list: async () => ({
          data: [{ id: "anthropic", integrationID: "anthropic", name: "Anthropic", package: "p" }],
        }),
      },
      integration: {
        ...integration,
        list: async () => ({
          data: [
            {
              id: "anthropic",
              name: "Anthropic",
              methods: [],
              connections: [
                {
                  type: "credential",
                  id: "cred_profile_0",
                  label: "Anthropic - Perso",
                  method: "key",
                },
              ],
            },
          ],
        }),
      },
    };
    const fetch = vi.fn(async () => ({ entries: [], errors: [], attempted: true }));
    const resolve = vi.fn(async (row: any) => ({
      ...row,
      value: {
        type: "oauth",
        access: "profile-token",
        expires: Date.now() + 60_000,
        methodID: "claude-code",
      },
    }));
    const adapter: QuotaProvider = {
      id: "anthropic",
      guiOAuth: true,
      guiKeyCredential: {
        matches: (row) => typeof row.value.key === "string",
        resolve,
      },
      fetch,
      isAvailable: async () => true,
    };
    const { accounts, providers } = await discoverGuiAccounts(catalog as never, [adapter], "auto");
    expect(accounts).toHaveLength(1);
    expect(accounts[0]?.bound).toBeDefined();
    expect(providers.map((p) => p.id)).not.toContain("anthropic");
    const bound = providers.find((p) => p.id === accounts[0]?.bound)!;
    await bound.fetch({} as never);
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledTimes(1);
    const passed = (fetch.mock.calls[0] as any)[0].guiCredential;
    expect(passed.integrationId).toBe("anthropic");
    expect(passed.value).toEqual({
      type: "oauth",
      access: "profile-token",
      expires: expect.any(Number),
      methodID: "claude-code",
    });

    resolve.mockRejectedValueOnce(new Error("Claude profile sign-in required"));
    const failed = await bound.fetch({} as never);
    expect(failed.errors).toEqual([
      { label: "anthropic", message: "Claude profile sign-in required" },
    ]);
  });

  it("leaves non-profile key connections unbound", async () => {
    const credentials = [
      {
        integrationId: "anthropic",
        id: "cred_api_key",
        label: "API key",
        registered: true,
        method: "key" as const,
        value: { type: "key", key: "sk-ant-api-key" },
      },
    ];
    const integration = createFakeIntegration(credentials);
    const catalog = {
      provider: {
        list: async () => ({
          data: [{ id: "anthropic", integrationID: "anthropic", name: "Anthropic", package: "p" }],
        }),
      },
      integration: {
        ...integration,
        list: async () => ({
          data: [
            {
              id: "anthropic",
              name: "Anthropic",
              methods: [],
              connections: [
                { type: "credential", id: "cred_api_key", label: "API key", method: "key" },
              ],
            },
          ],
        }),
      },
    };
    const adapter: QuotaProvider = {
      id: "anthropic",
      guiOAuth: true,
      guiKeyCredential: {
        matches: (row) => typeof row.value.key === "string" && row.value.key.startsWith("{"),
        resolve: async () => undefined,
      },
      fetch: async () => ({ entries: [], errors: [], attempted: true }),
      isAvailable: async () => true,
    };
    const { accounts, providers } = await discoverGuiAccounts(catalog as never, [adapter], "auto");
    expect(accounts[0]?.bound).toBeUndefined();
    expect(providers.map((p) => p.id)).toContain("anthropic");
  });

  it("gives each Claude profile only its own provider so the header follows the session model", async () => {
    const pointer = (profileId: string, profileName: string) =>
      JSON.stringify({ claudeAccount: true, profileId, profileName, identity: "pin" });
    const credentials = [
      {
        integrationId: "anthropic",
        id: "cred_personal",
        label: "Personnel",
        registered: true,
        method: "key" as const,
        value: { type: "key", key: pointer("personal", "Personnel") },
      },
      {
        integrationId: "anthropic",
        id: "cred_work",
        label: "Entreprise",
        registered: true,
        method: "key" as const,
        value: { type: "key", key: pointer("work", "Entreprise") },
      },
    ];
    const integration = createFakeIntegration(credentials);
    const catalog = {
      provider: {
        list: async () => ({
          data: [
            { id: "anthropic", integrationID: "anthropic", name: "Anthropic", package: "p" },
            {
              id: "anthropic-profile-personal",
              integrationID: "anthropic",
              name: "Claude · Personnel",
              canonical: "anthropic",
              package: "p",
            },
            {
              id: "anthropic-profile-work",
              integrationID: "anthropic",
              name: "Claude · Entreprise",
              canonical: "anthropic",
              package: "p",
            },
          ],
        }),
      },
      integration: {
        ...integration,
        list: async () => ({
          data: [
            {
              id: "anthropic",
              name: "Claude",
              methods: [],
              connections: credentials.map((c) => ({
                type: "credential",
                id: c.id,
                label: c.label,
                method: "key",
              })),
            },
          ],
        }),
      },
    };
    const { accounts } = await discoverGuiAccounts(catalog as never, [anthropicProvider], "auto");
    expect(accounts.map((a) => a.providerIds)).toEqual([
      ["anthropic-profile-personal"],
      ["anthropic-profile-work"],
    ]);
    const raw = {
      exportedAt: 100,
      cacheAgeSeconds: 0,
      providers: Object.fromEntries(
        accounts.map((a, i) => [
          a.bound,
          {
            status: "ok",
            fetchedAt: 99,
            entries: [
              {
                renderType: "percent",
                percentRemaining: 70 - i * 10,
                sourceId: credentials[i].id,
                authority: "provider_reported",
                resultType: "quota",
              },
            ],
          },
        ]),
      ),
    } as never;
    const snapshot = toGuiQuotaSnapshot(raw);
    namePanel(snapshot, raw, accounts);
    const displays = Object.values(snapshot.providers).map((p) => p.windows[0].display);
    expect(displays).toEqual([
      {
        name: "Claude · Personnel",
        providers: ["anthropic-profile-personal", "anthropic"],
        active: true,
      },
      {
        name: "Claude · Entreprise",
        providers: ["anthropic-profile-work"],
        active: true,
      },
    ]);
    // Rune's header picks the sole card whose providers include the session provider.
    const select = (provider: string) =>
      displays.filter((d) => d?.providers.includes(provider) && d.active);
    expect(select("anthropic-profile-personal").map((d) => d?.name)).toEqual([
      "Claude · Personnel",
    ]);
    expect(select("anthropic-profile-work").map((d) => d?.name)).toEqual(["Claude · Entreprise"]);
  });
});
