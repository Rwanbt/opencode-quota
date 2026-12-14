// Native Rune window plugin. The server owns provider requests and cache policy.
const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");

const palette = require("./palette");
const line = Object.freeze({ size: 13, weight: "regular", lineHeight: 16, tracking: -0.04 });
const sub = Object.freeze({ size: 12, weight: "regular", lineHeight: 16, tracking: -0.02 });
const micro = { size: 11, lineHeight: 14, tracking: 0.02, tabular: true };
const names = {
  openai: "OpenAI",
  anthropic: "Anthropic",
  "opencode-go": "OpenCode Go",
  opencode: "OpenCode Zen",
  copilot: "GitHub Copilot",
  "minimax-coding-plan": "MiniMax",
  "google-gemini-cli": "Gemini",
  "google-agy": "Antigravity",
  zai: "Z.ai",
};
const aliases = {
  "github-copilot": "copilot",
  "opencode-go-subscription": "opencode-go",
  codex: "openai",
  chatgpt: "openai",
  minimax: "minimax-coding-plan",
};

function cards(snapshot, provider) {
  const result = [];
  for (const [id, source] of Object.entries(snapshot.providers)) {
    if (!Array.isArray(source.windows)) continue;
    const groups = new Map();
    for (const w of source.windows) {
      if (!Number.isFinite(w.percentRemaining)) continue;
      const number = w.account || 1;
      if (!groups.has(number)) groups.set(number, []);
      groups.get(number).push({
        label:
          { Weekly: "Semaine", Monthly: "Mois", "5h": "5 heures", Daily: "Jour" }[w.window] ||
          w.window ||
          "Quota",
        used: Math.round(100 - Math.min(100, Math.max(0, w.percentRemaining))),
        reset: w.resetAt,
      });
    }
    const selected = id === (aliases[provider] || provider);
    for (const [number, windows] of groups) {
      const name = (names[id] || id) + (groups.size > 1 ? " · " + number : "");
      result.push({
        id,
        selected,
        name,
        windows,
        at: source.fetchedAt,
        used: Math.max(...windows.map((w) => w.used)),
      });
    }
  }
  return result.sort((a, b) => Number(b.selected) - Number(a.selected));
}

function duration(seconds) {
  const m = Math.ceil(seconds / 60);
  if (m < 60) return m + " min";
  const h = Math.floor(m / 60);
  return h < 24 ? h + " h " + (m % 60) + " min" : Math.floor(h / 24) + " j " + (h % 24) + " h";
}

function color(value) {
  return value >= 90 ? "status-danger" : value >= 70 ? "status-warning" : "icon-base";
}

function ring(percent) {
  return ui.progressCircle({
    appearance: "indicator",
    size: 16,
    strokeWidth: 2,
    percentage: percent,
    overlay: "surface-press",
  });
}

function track(percent, tint, width, height) {
  return ui.box(
    { w: width, h: height, radius: 1.5, fill: "surface-2", shrink: false },
    percent > 0
      ? [ui.box({ w: Math.max(2, (width * percent) / 100), h: height, radius: 1.5, fill: tint })]
      : [],
  );
}

function section(card, now, width, tone) {
  const bar = width < 330 ? 38 : 68;
  const rows = [];
  for (const w of card.windows) {
    if (rows.length) rows.push(ui.box({ w: "full", h: 0.5, fill: "border-weak" }));
    const reset = !w.reset ? "" : w.reset > now ? duration(w.reset - now) : "À vérifier";
    rows.push(
      ui.row(
        {
          w: "full",
          h: 32,
          px: 12,
          gap: 8,
          align: "center",
          help: reset ? "Réinitialisation · " + reset : w.label,
        },
        [
          ui.box({ w: 6, h: 6, radius: 3, fill: tone.dotHex }),
          ui.text(w.label, line, { color: "text-chrome", shrink: true, truncate: true }),
          ui.spacer(),
          ui.text(reset, micro, { color: "text-faint", noWrap: true }),
          track(w.used, tone.dotHex, bar, 3),
          ui.text(w.used + " %", sub, { color: "text-muted", tabular: true, noWrap: true }),
        ],
      ),
    );
  }
  return ui.col({ w: "full", gap: 4 }, [
    ui.row({ w: "full", h: 20, align: "center", justify: "between" }, [
      ui.text(card.name, sub, { color: "text-muted", truncate: true, shrink: true }),
      ui.text(card.used + " % utilisés", micro, { color: "text-faint" }),
    ]),
    ui.col(
      { w: "full", radius: 6, fill: "bg-base", border: "border-base", borderWidth: 0.5, pad: 0.5 },
      rows,
    ),
  ]);
}

module.exports = plugin.defineWindow((ctx) => {
  const server = ctx.GetService("Server");
  const sessions = ctx.GetService("Sessions");
  const layout = ctx.GetService("Layout");
  const system = ctx.GetService("System");
  const changed = ctx.CreateSignal();
  let disposed = false;
  let cache;
  ctx.Disposing.Connect(() => {
    disposed = true;
    cache = undefined;
  });

  function read(s, force = false) {
    changed.Version();
    const key = s.serverId + "\n" + s.directory;
    if (!cache || cache.key !== key) cache = { key, next: 0 };
    const entry = cache;
    if (entry.busy || (!force && system.Now() < entry.next)) return entry;
    entry.busy = true;
    task.defer(async () => {
      if (disposed || entry !== cache) return;
      try {
        const response = await server.RpcAsync(
          "slkiser.opencode-quota",
          "snapshot",
          {},
          { server: s.serverId, directory: s.directory, timeout: 8 },
        );
        const data = response.json?.output;
        if (
          !response.ok ||
          data?.version !== 1 ||
          !Number.isFinite(data.generatedAt) ||
          !data.providers
        )
          throw new Error("snapshot");
        entry.data = data;
        entry.received = system.Now();
        entry.failed = false;
      } catch {
        entry.failed = true;
      }
      entry.busy = false;
      entry.next = system.Now() + 55000;
      if (!disposed && entry === cache) changed.Fire();
    });
    return entry;
  }

  task.spawn(async () => {
    while (!disposed) {
      await task.wait(60);
      if (!disposed && cache) changed.Fire();
    }
  });

  // Look up connection metadata only when the panel is in use. A connection
  // without a usage API is not evidence of a paid subscription.
  function connections(s, entry) {
    if (entry.listing || system.Now() < (entry.nextList || 0)) return;
    entry.listing = true;
    task.defer(async () => {
      if (disposed || entry !== cache) return;
      try {
        const response = await server.RequestAsync("GET", "/api/integration", undefined, {
          server: s.serverId,
          directory: s.directory,
          timeout: 8,
        });
        if (response.ok && Array.isArray(response.json?.data)) {
          entry.connected = response.json.data
            .filter((i) => i.connections?.length)
            .map((i) => ({ id: i.id, name: i.name || i.id, count: i.connections.length }));
        }
      } catch {
        entry.connected = [];
      }
      entry.listing = false;
      entry.nextList = system.Now() + 55000;
      if (!disposed && entry === cache) changed.Fire();
    });
  }

  function state(s) {
    const entry = read(s);
    const list = entry.data ? cards(entry.data, s.providerId || s.usageProviderId) : [];
    const active = list.find((c) => c.selected);
    // The server timestamps resets; use the local clock only for elapsed time.
    const elapsed = Math.max(0, Math.floor((system.Now() - entry.received) / 1000));
    const now = entry.data ? entry.data.generatedAt + elapsed : 0;
    const age = entry.data
      ? Math.max(0, active?.at ? now - active.at : entry.data.cacheAgeSeconds + elapsed)
      : 0;
    return { entry, list, active, now, age };
  }

  ctx.AddSlot({
    id: "meter",
    at: "session.header",
    order: 11,
    render: (_view, props) => {
      const s = sessions.Routed();
      if (!s || props.active === false || (props.sessionId && props.sessionId !== s.id)) return;
      const { entry, active, age } = state(s);
      const key = "quota-meter-" + s.id;
      const value = active ? active.used + " %" : entry.busy ? "…" : "—";
      const title = active ? active.name + " · " + value + " utilisés" : "Quotas des abonnements";
      const stale = entry.data && (entry.failed || age > 600);
      const children = [
        ui.progressCircle({
          appearance: "indicator",
          size: 16,
          strokeWidth: 2,
          percentage: active?.used || 0,
          progress: stale ? "status-warning" : color(active?.used || 0),
          overlay: "surface-press",
        }),
      ];
      if (!props.compact)
        children.push(ui.text("Quota " + value, { size: 12, tabular: true, color: "text-muted" }));
      return ui.row({ align: "center" }, [
        ui.row(
          {
            key,
            role: "button",
            focusable: true,
            h: 28,
            gap: 6,
            px: 8,
            radius: 6,
            align: "center",
            hover: "surface-hover",
            press: "surface-press",
            label: title,
            help: title + (stale ? " · données anciennes" : ""),
            onPress: () => layout.TogglePanel("main", { sessionId: s.id, pane: "side" }),
          },
          children,
        ),
      ]);
    },
  });

  ctx.AddPanel({
    id: "main",
    title: "Quotas",
    icon: "status",
    description: "Abonnements et consommation",
    mobile: { title: "Quotas", order: 41, kind: "menu", icon: "status" },
    label: (_view, props) => {
      const s = sessions.Get(props.sessionId);
      const pct = s && s.id === sessions.Routed()?.id ? state(s).active?.used : 0;
      return ui.row({ shrink: true, minW: 0, gap: 8, align: "center" }, [
        ring(pct || 0),
        ui.text("Quotas", line, { color: "text-muted", truncate: true, shrink: true, minW: 0 }),
      ]);
    },
    render: (_view, props) => {
      const s = sessions.Get(props.sessionId);
      if (!s || s.id !== sessions.Routed()?.id) return;
      const { entry, list, active, age, now } = state(s);
      if (props.active) connections(s, entry);
      const pal = palette.resolve(ctx.GetService("Theme"));
      const pad = props.width < 380 ? 14 : 20;
      const width = Math.max(1, (props.width || 440) - 2 * pad);
      const hues = ["files", "agents", "shell", "skills", "mcp", "agents_global"];
      const pct = active ? active.used + "%" : "—";
      const body = [
        ui.row({ w: "full", align: "center", gap: 7 }, [
          ring(active?.used || 0),
          ui.text(pct, {
            size: 16,
            weight: "medium",
            lineHeight: 20,
            tracking: -0.04,
            tabular: true,
            color: "text-chrome",
          }),
          ui.text("·", line, { color: "text-faint" }),
          ui.text(active?.name || "Quota du modèle indisponible", line, {
            color: "text-muted",
            truncate: true,
            shrink: true,
          }),
          ui.spacer(),
          ui.button({
            key: "quota-read",
            text: "Relire",
            variant: "ghost-muted",
            size: "small",
            onPress: () => {
              entry.nextList = 0;
              read(s, true);
              changed.Fire();
            },
          }),
        ]),
      ];
      if (active) body.push(track(active.used, palette.cat(pal, "files").dotHex, width, 4));
      const status = entry.failed
        ? entry.data
          ? "Cache · " + duration(age)
          : "RPC indisponible"
        : age < 60
          ? "À l’instant"
          : "Il y a " + duration(age);
      body.push(
        ui.row({ w: "full", justify: "between", align: "center" }, [
          ui.text(list.length + (list.length > 1 ? " abonnements" : " abonnement"), sub, {
            color: "text-muted",
          }),
          ui.text(entry.busy ? "Lecture…" : status, micro, { color: "text-faint" }),
        ]),
      );
      list.forEach((card, i) => {
        body.push(section(card, now, width, palette.cat(pal, hues[i % hues.length])));
      });
      const missing = (entry.connected || []).filter(
        (i) =>
          !list.some(
            (card) =>
              card.id === (aliases[i.id] || i.id) ||
              (i.id === "opencode" && card.id === "opencode-go"),
          ),
      );
      if (missing.length) {
        body.push(ui.text("Connexions sans quota disponible", sub, { color: "text-muted" }));
        body.push(
          ui.col(
            { w: "full", radius: 6, border: "border-base", borderWidth: 0.5, pad: 0.5 },
            missing.map((i) =>
              ui.row({ w: "full", h: 28, px: 12, gap: 8, align: "center" }, [
                ui.text(i.name, line, { color: "text-chrome", shrink: true, truncate: true }),
                ui.spacer(),
                ui.text(i.count + (i.count > 1 ? " connexions" : " connexion"), micro, {
                  color: "text-faint",
                }),
              ]),
            ),
          ),
        );
      }
      if (s.cost > 0)
        body.push(
          ui.row({ w: "full", justify: "between", align: "center" }, [
            ui.text("Coût de la session", sub, { color: "text-muted" }),
            ui.text(ctx.GetService("I18n").Number(s.cost, { style: "currency" }), micro, {
              color: "text-faint",
            }),
          ]),
        );
      return ui.col({ w: "full", h: "full", pt: props.placement === "mobile" ? 0 : 6 }, [
        ui.col({ w: "full", grow: 1, minH: 0, scrollY: true }, [
          ui.col({ w: "full", px: pad, pt: 10, pb: 18, gap: 9 }, body),
        ]),
      ]);
    },
  });
});
