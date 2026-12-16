import { discoverGuiAccounts } from "./gui-accounts.js";
import { createExportProviderContext } from "./quota-export.js";
import { quotaFailure } from "./quota-failure.js";
import { collectConcreteEnabledProviderIds } from "./quota-render-data.js";
import { resolveQuotaRuntimeContext } from "./quota-runtime-context.js";
import { fetchQuotaProviderResult } from "./quota-state.js";
import type { QuotaSurfaceHost } from "./quota-surface-data.js";

const MIN_INTERVAL_MS = 300_000;
const ERROR_BACKOFF_MS = 900_000;
const MAX_PROVIDERS = 32;

type Outcome = { intervalMs: number; failed: boolean };

type Retry = { issue: ReturnType<typeof quotaFailure>; attempts: number; next: number };
type RefreshState = {
  retries: Map<string, Retry>;
  running?: Promise<Outcome>;
  manualAfter: number;
  cursor?: number;
};
const states = new WeakMap<QuotaSurfaceHost, RefreshState>();
export function guiIssue(host: QuotaSurfaceHost, id: string) {
  return states.get(host)?.retries.get(id)?.issue;
}
export function resetGuiRetries(host: QuotaSurfaceHost) {
  states.get(host)?.retries.clear();
}

export async function warmGuiQuotaCache(host: QuotaSurfaceHost, manual = false): Promise<Outcome> {
  let state = states.get(host);
  if (!state) {
    state = { retries: new Map(), manualAfter: 0 };
    states.set(host, state);
  }
  if (state.running) return state.running;
  if (manual && Date.now() < state.manualAfter)
    return { intervalMs: MIN_INTERVAL_MS, failed: false };
  if (manual) state.manualAfter = Date.now() + 30000;
  state.running = runPass(host, state, manual);
  try {
    return await state.running;
  } finally {
    state.running = undefined;
  }
}

async function runPass(
  host: QuotaSurfaceHost,
  state: RefreshState,
  manual: boolean,
): Promise<Outcome> {
  const runtime = await resolveQuotaRuntimeContext({
    client: host.client,
    roots: host.roots,
    configureTelemetry: false,
  });
  const intervalMs = Math.max(MIN_INTERVAL_MS, runtime.config.minIntervalMs);
  if (!runtime.config.enabled || (!manual && !runtime.config.guiBackgroundRefresh.enabled)) {
    return { intervalMs, failed: false };
  }
  const ctx = { ...createExportProviderContext(runtime), gui: true };
  const catalog = await discoverGuiAccounts(
    host.catalog,
    runtime.providers,
    runtime.config.enabledProviders,
  );
  const eligible = await collectConcreteEnabledProviderIds({
    providers: catalog.providers,
    ctx,
    enabledProviders: catalog.enabled,
  });

  for (const id of state.retries.keys()) if (!eligible.includes(id)) state.retries.delete(id);
  let failed = false;
  const ready = catalog.providers.filter((item) => eligible.includes(item.id));
  const start = (state.cursor ?? 0) % Math.max(1, ready.length);
  state.cursor = ready.length > MAX_PROVIDERS ? start + MAX_PROVIDERS : 0;
  for (const provider of [...ready.slice(start), ...ready.slice(0, start)].slice(
    0,
    MAX_PROVIDERS,
  )) {
    const previous = state.retries.get(provider.id);
    if (!manual && previous && previous.next > Date.now()) continue;
    let issue: Retry["issue"] | undefined;
    try {
      const result = await fetchQuotaProviderResult({
        provider,
        ctx,
        ttlMs: manual ? 0 : intervalMs,
      });
      if (result.errors.length) issue = quotaFailure(result.errors[0].message);
    } catch {
      issue = "unavailable";
    }
    if (!issue) {
      state.retries.delete(provider.id);
      continue;
    }
    failed = true;
    const attempts = Math.min((previous?.attempts ?? 0) + 1, 4);
    state.retries.set(provider.id, {
      issue,
      attempts,
      next: Date.now() + intervalMs * 2 ** (attempts - 1),
    });
  }
  return { intervalMs, failed };
}

/**
 * One outstanding loop per plugin setup, no overlapping runs. Re-read config
 * each cycle so disabling or changing enabled providers takes effect.
 * Cleanup prevents any new requests, while the cache layer rechecks identity
 * before committing an already-in-flight result.
 */
export function startGuiBackgroundRefresh(warm: () => Promise<Outcome>): () => void {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const schedule = (ms: number) => {
    if (stopped) return;
    timer = setTimeout(() => void tick(), ms);
    timer.unref?.();
  };
  const tick = async () => {
    if (stopped) return;
    let delay = ERROR_BACKOFF_MS;
    try {
      const result = await warm();
      delay = result.failed ? Math.max(ERROR_BACKOFF_MS, result.intervalMs) : result.intervalMs;
    } catch {
      // Do not include potentially sensitive exception messages in logs.
    } finally {
      schedule(delay);
    }
  };
  schedule(0);
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
  };
}
