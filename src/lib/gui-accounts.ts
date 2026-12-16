import { createHash } from "node:crypto";
import type { QuotaProvider } from "./entries.js";
import type { GuiQuotaSnapshot } from "./gui-snapshot.js";
import { credentialRowForSlot, scrubCredentialErrorText } from "./opencode-auth.js";
import { getQuotaProviderDisplayLabel, getQuotaProviderRuntimeIds } from "./provider-metadata.js";
import type { QuotaExport } from "./quota-export-types.js";
import type { QuotaSurfaceHost } from "./quota-surface-data.js";
import { deriveResolvedAuthIdentity } from "./resolved-auth-identity.js";

type Catalog = NonNullable<QuotaSurfaceHost["catalog"]>;
type Integration = Awaited<ReturnType<Catalog["integration"]["list"]>>["data"][number];
type ModelProvider = Awaited<ReturnType<Catalog["provider"]["list"]>>["data"][number];
type Login = Extract<Integration["connections"][number], { type: "credential" }>;
type Account = {
  source?: string;
  integration: string;
  name: string;
  providers: string[];
  active: boolean;
  bound?: string;
};
const methodIds = (info: Integration) =>
  info.methods?.flatMap((m) => (m.type === "oauth" ? [m.id] : [])) ?? [];

// A display name, an id prefix or a shared model API alone never authorizes forwarding a token.
function adapterFor(
  info: Integration,
  models: ModelProvider[],
  inventory: Integration[],
  adapters: QuotaProvider[],
) {
  const direct = adapters.find(
    (p) => getQuotaProviderRuntimeIds(p.id).includes(info.id) || p.id === info.id,
  );
  if (direct) return { adapter: direct, methods: undefined };
  const candidates = adapters.flatMap((adapter) => {
    const ids = getQuotaProviderRuntimeIds(adapter.id);
    const canonical = inventory.filter((i) => ids.includes(i.id));
    const methods = canonical.flatMap(methodIds).filter((id) => methodIds(info).includes(id));
    if (!methods.length) return [];
    const linked = models.filter((m) => (m.integrationID ?? m.id) === info.id);
    const compatible = linked.some((m) =>
      m.canonical
        ? ids.includes(m.canonical)
        : models.some(
            (base) => ids.includes(base.id) && base.package && base.package === m.package,
          ),
    );
    // Inactive base providers may be omitted by provider.list(). A unique shared
    // OAuth method still binds the login, checked again on the resolved value.
    if (linked.length && !compatible && models.some((m) => ids.includes(m.id))) return [];
    if (linked.some((m) => m.canonical && !ids.includes(m.canonical))) return [];
    if (!linked.length) return [];
    return [{ adapter, methods }];
  });
  return candidates.length === 1 ? candidates[0] : undefined;
}

function bindOAuth(
  catalog: Catalog,
  info: Integration,
  login: Login,
  adapter: QuotaProvider,
  methods?: string[],
): QuotaProvider {
  const id =
    adapter.id +
    "-" +
    createHash("sha256")
      .update(JSON.stringify([info.id, login.id]))
      .digest("hex")
      .slice(0, 24);
  async function read() {
    const row = await credentialRowForSlot(
      catalog.integration,
      { connection: login, integrationId: info.id },
      ["oauth"],
    );
    const value = row.value;
    if (
      row.resolveError ||
      value.type !== "oauth" ||
      typeof value.access !== "string" ||
      !value.access.trim() ||
      (typeof value.expires === "number" && value.expires <= Date.now()) ||
      (methods && !methods.includes(String(value.methodID)))
    )
      return;
    return { ...row, integrationId: adapter.id };
  }
  return {
    id,
    isAvailable: async () => true,
    cachePolicy: {
      kind: "resolved-auth",
      async resolveIdentity() {
        const row = await read();
        if (!row) return null;
        return deriveResolvedAuthIdentity({
          providerId: id,
          principal: { kind: "credential", value: String(row.value.access) },
        });
      },
    },
    async fetch(ctx) {
      const row = await read();
      if (!row)
        return {
          attempted: true,
          entries: [],
          errors: [{ label: adapter.id, message: "OAuth login required" }],
        };
      return adapter.fetch({ ...ctx, gui: true, guiCredential: row });
    },
  };
}

export async function discoverGuiAccounts(
  catalog: Catalog | undefined,
  base: QuotaProvider[],
  enabled: string[] | "auto",
) {
  const accounts: Account[] = [];
  const providers = base.slice();
  if (!catalog) return { accounts, providers, enabled };
  const [inventory, models] = await Promise.all([
    catalog.integration
      .list()
      .then((r) => r.data)
      .catch(() => []),
    catalog.provider
      .list()
      .then((r) => r.data)
      .catch(() => []),
  ]);
  const adapters = base.filter((p) => p.guiOAuth);
  const replacements = new Set<string>();
  const selected = enabled === "auto" ? enabled : enabled.slice();
  for (const info of inventory) {
    if (!info.connections?.length) continue;
    const linked = models.filter((m) => (m.integrationID ?? m.id) === info.id);
    const match = adapterFor(info, models, inventory, adapters);
    const active =
      info.connections.length > 1
        ? await catalog.integration.connection.active(info.id).catch(() => undefined)
        : info.connections[0];
    for (const [index, c] of info.connections.entries()) {
      const label = c.type === "credential" ? scrubCredentialErrorText(c.label || "") : "";
      const title = scrubCredentialErrorText(info.name || linked[0]?.name || info.id);
      const suffix =
        label && label !== title && label !== "default"
          ? label
          : info.connections.length > 1
            ? String(index + 1)
            : "";
      const item: Account = {
        integration: info.id,
        name: suffix ? title + " · " + suffix : title,
        providers: [...new Set([info.id, ...linked.map((m) => m.id)])],
        active:
          c === active ||
          (c.type === "credential" && active?.type === "credential" && active.id === c.id),
      };
      accounts.push(item);
      if (c.type !== "credential") continue;
      item.source = c.id;
      if (!match || c.method !== "oauth") continue;
      const { adapter, methods } = match;
      if (selected !== "auto" && !selected.includes(adapter.id) && !selected.includes(info.id))
        continue;
      const scoped = bindOAuth(catalog, info, c, adapter, methods);
      if (getQuotaProviderRuntimeIds(adapter.id).includes(info.id)) replacements.add(adapter.id);
      item.bound = scoped.id;
      providers.push(scoped);
      if (selected !== "auto") selected.push(scoped.id);
    }
  }
  return {
    accounts,
    providers: providers.filter((p) => !replacements.has(p.id)),
    enabled: selected,
  };
}

export function namePanel(snapshot: GuiQuotaSnapshot, cached: QuotaExport, accounts: Account[]) {
  const seen = new Set<Account>();
  for (const [id, p] of Object.entries(snapshot.providers)) {
    const raw = cached.providers[id];
    const entries =
      raw && "entries" in raw
        ? raw.entries?.filter(
            (e) => e.renderType === "percent" && Number.isFinite(e.percentRemaining),
          )
        : [];
    const candidates = accounts.filter(
      (a) => a.integration === id || getQuotaProviderRuntimeIds(id).includes(a.integration),
    );
    for (const [index, w] of p.windows.entries()) {
      const source = entries?.[index]?.sourceId;
      const match =
        accounts.find((a) => a.bound === id || Boolean(source && a.source === source)) ??
        (!source && candidates.length === 1 ? candidates[0] : undefined);
      if (match) {
        seen.add(match);
        w.display = { name: match.name, providers: match.providers, active: match.active };
      } else {
        w.display = {
          name: getQuotaProviderDisplayLabel(id) + (w.account ? " · " + w.account : ""),
          providers: [id, ...getQuotaProviderRuntimeIds(id)],
          active: true,
        };
      }
    }
  }
  snapshot.unmeasured = accounts
    .filter((a) => !seen.has(a))
    .map((a) => {
      const issue = snapshot.providers[a.bound ?? a.integration]?.issue;
      return { name: a.name, ...(issue ? { issue } : {}) };
    });
}
