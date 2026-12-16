# Native GUI integration: quota snapshot contract (experimental)

This fork's first GUI increment adds a **read-only** `snapshot` method to
`slkiser.opencode-quota`'s existing OpenCode v2 server RPC. This is a data
contract only; it does **not** inject a widget into OpenCode Desktop/Web yet.

## Rune: dynamic connections

Rune calls `panel({refresh: false})` for named readings, or passes `true` for
a manual refresh. This RPC includes display labels and provider routing IDs.
Keep its output private. The anonymous snapshot and export projection do not
receive the panel labels. Use synthetic data for public screenshots.

Discovery joins OpenCode's integration and provider catalogs on each pass.
Every connection appears, including those without a measurable usage API.
The panel distinguishes connections from confirmed quota readings. OAuth
adapters opt into individual account collection. An alias must share a
compatible OAuth method with the original integration and pass the resolved
method check. A new quota protocol still requires a provider implementation.

## P1: opt-in background warming for Desktop/Web

Add the following to your global or project
`opencode-quota/quota-toast.jsonc`:

```jsonc
{
  "enabledProviders": "auto",
  "guiBackgroundRefresh": { "enabled": true },
  "minIntervalMs": 300000
}
```

Restart OpenCode. The **server plugin** starts one sequential cache-warming
pass after activation. Each failing provider retries independently after
one, two, four and then eight intervals (minimum interval: five minutes).
A failure to start the entire pass retries after at least fifteen minutes.
The explicit `refresh({})` RPC coalesces concurrent requests, permits one manual
pass per 30 seconds and works even when automatic refresh is off.
The GUI hides observations after 24 hours. Diagnostic codes are limited to
`temporary`, `auth` and `unavailable`. Temporary failures preserve the previous
reading only for a verified matching account scope. It uses the existing provider availability checks,
identity-scoped quota cache and request timeouts. No request is made by
`snapshot({})` itself, by pointer hover or by model inference. Disabling the
setting stops automatic refresh on the next configuration read; restart to
cancel a running plugin instance. Defaults remain network-opt-out for this
new background behavior.

On Windows, account-specific cache identities use an **ephemeral in-process
HMAC key**: quota responses can be reused during the active process, but are
not written to the durable quota cache. A change of authenticated account
produces a different cache identity. A missing identity fails closed and never
reads another account's process-local snapshot. This keeps the GUI usable on
Windows without saving credential-derived identifiers or responses under
unprotected persistent storage.

**Important:** enabling P1 makes cached data available. It does not install
GUI code into stock Desktop. See the separate prototype patch PR #4 and the
still-open extension API discussion.

## Current contract

- Request: `QuotaRpc.methods.snapshot` with `{}` (no refresh options).
- Response: `GuiQuotaSnapshot` (`version: 1`), with `generatedAt`,
  `cacheAgeSeconds`, and canonical provider IDs keyed in `providers`.
- Provider rows have `status` (`ok`, `partial`, `error`, `unavailable`),
  optional `fetchedAt` and `windows`.
- A window includes `percentRemaining` (0–100), a recognized `window` when
  known, optional Unix-second `resetAt`/`observedAt`, `resultType` and
  `authority` (`provider_reported` or `locally_derived`).

The method reads the **existing provider cache** using the same identity-bound
cache lookup as the JSON export. It never calls the provider's `fetch` method
and never calls a model. Missing cache data yields `unavailable`, not invented
percentages. The UI must show cache age and avoid treating cached data as live.

Only allowlisted numeric quota fields pass to the GUI. Account identifiers,
source IDs, raw details, provider error strings and arbitrary text/monetary
values are deliberately excluded. Some providers offer only value-based limits,
so their GUI `windows` may be empty in this first contract; keep CLI/TUI reports
as the fallback and do not render an artificial bar.

## Desktop/Web adapter — not implemented yet

The OpenCode v2 desktop app uses Electron and its internal SolidJS GUI
extensions at `packages/gui-extensions`. The existing context trigger and
tooltip are in `src/context/indicator.tsx`, registered in the `session.header`
slot by `src/context/renderer.tsx`. The GUI extension registry is currently a
built-in composition, **not** a generic npm-plugin GUI extension loader.

Proposed independent OpenCode increment:

1. Introduce an opt-in, typed, read-only quota-view contribution point usable
   by external plugins, or a host-owned quota widget with a strict adapter.
2. Keep the current context circle and click action; extend its hover/focus
   popup with context percentage and provider quota bars, sources and reset
   countdowns. Use a normal click/focus accessible fallback for touch devices.
3. Maintain a visible missing/stale/partial state, update relative countdowns
   client-side, and **never refresh quota providers on hover**.
4. Prove isolation, teardown, XSS-resistant text handling, latency and
   consistency in both Desktop and Web component tests before upstream PRs.

The upstream UI extension discussion is
[anomalyco/opencode#43132](https://github.com/anomalyco/opencode/issues/43132).
Do not rely on DOM injection, Tauri hooks or external CSS overrides.
