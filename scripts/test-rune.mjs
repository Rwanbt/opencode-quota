import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { runInNewContext } from "node:vm";

const bundle = process.env.RUNE_BUNDLE;
const root = bundle ? resolve(bundle) : join(import.meta.dirname, "../rune");
const read = (path) => readFileSync(path, "utf8");
test(
  "install twice in an isolated profile without replacing existing settings",
  { skip: !bundle },
  (t) => {
    const dir = mkdtempSync(join(tmpdir(), "quota test "));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const config = join(dir, "opencode.jsonc");
    const before = '{ // preserved\n"plugins":["other"],}';
    writeFileSync(config, before);
    const profile = join(
      dir,
      process.platform === "darwin" ? "Library/Application Support" : "",
      "rune-opencode.stable",
    );
    mkdirSync(profile, { recursive: true });
    const env = {
      ...process.env,
      HOME: dir,
      APPDATA: dir,
      XDG_DATA_HOME: dir,
      RUNE_DIRS_ROOT: "",
      OPENCODE_CONFIG: config,
      OPENCODE_CONFIG_DIR: dir,
    };
    const install = () =>
      execFileSync(process.execPath, ["install.mjs"], { cwd: root, env, stdio: "pipe" });
    install();
    const first = read(config);
    install();
    assert.equal(read(config), first);
    assert.match(first, /preserved/);
    assert.match(first, /"other"/);
    assert.match(first, /opencode-quota\/dist/);
    assert.equal(
      JSON.parse(read(join(dir, "opencode-quota/quota-toast.jsonc"))).guiBackgroundRefresh.enabled,
      true,
    );
    for (const file of ["init.js", "palette.js", "plugin.toml"])
      assert.equal(
        read(join(profile, "plugins/opencode-quota", file)),
        read(join(root, "opencode-quota", file)),
      );
    writeFileSync(config, "{broken");
    assert.throws(install);
    assert.equal(read(config), "{broken");
  },
);

for (const dark of [true, false])
  test(`Rune header and side panel, dark=${dark}`, async () => {
    const pending = [];
    const methods = [];
    const task = { spawn: () => {}, defer: (fn) => pending.push(fn()) };
    const load = (file, modules = {}) => {
      const module = {};
      runInNewContext(read(join(root, "opencode-quota", file)), {
        module,
        require: (key) => modules[key],
        task,
      });
      return module.exports;
    };
    const ui = new Proxy(
      {},
      {
        get:
          () =>
          (...args) =>
            args,
      },
    );
    const start = load("init.js", {
      "@opencode/plugin": { defineWindow: (fn) => fn },
      "@opencode/ui": ui,
      "./palette": load("palette.js"),
    });
    const session = { id: "demo", providerId: "opencode-go" };
    const windows = [1, 2].map((account) => ({
      account,
      display: {
        name: account === 1 ? "Alpha" : "Beta",
        providers: ["opencode-go"],
        active: account === 1,
      },
      window: "5h",
      percentRemaining: account * 30,
    }));
    let slot, panel, opened;
    const services = {
      Server: {
        RpcAsync: async (_, method, input) => ({
          recorded: methods.push([method, input.refresh]),
          ok: true,
          json: {
            output: {
              version: 1,
              generatedAt: 100,
              unmeasured: [{ name: "Example API" }, { name: "Future plugin", issue: "auth" }],
              providers: { "opencode-go": { windows, fetchedAt: 100, issue: "temporary" } },
            },
          },
        }),
      },
      System: { Now: () => 1000 },
      Theme: {
        Current: () => ({ id: "test" }),
        IsDark: () => dark,
        Resolve: () => (dark ? "#121212ff" : "#eeeeeeff"),
      },
      Sessions: { Get: () => session, Routed: () => session },
      Layout: {
        TogglePanel: (...args) => {
          opened = args;
        },
      },
    };
    start({
      GetService: (key) => services[key],
      CreateSignal: () => ({ Fire() {}, Version() {} }),
      Disposing: { Connect() {} },
      AddSlot: (value) => {
        slot = value;
      },
      AddPanel: (value) => {
        panel = value;
      },
    });
    assert.equal(slot.at, "session.header");
    assert.equal(slot.render(null, { active: false }), undefined);
    slot.render(null, {});
    await Promise.all(pending);
    const header = slot.render(null, {});
    const headerJson = JSON.stringify(header);
    assert.match(headerJson, /70 %/);
    assert.doesNotMatch(headerJson, /Quota 70 %/);
    header
      .flat(Infinity)
      .find((item) => item?.onPress)
      .onPress();
    assert.equal(
      JSON.stringify(opened),
      JSON.stringify([panel.id, { sessionId: "demo", pane: "side" }]),
    );
    const render = () =>
      JSON.stringify(panel.render(null, { sessionId: "demo", width: 400, active: true }));
    render();
    await Promise.all(pending);
    const view = render();
    assert.match(view, /Échec temporaire/);
    assert.match(view, /Reconnexion nécessaire/);
    assert.deepEqual(methods, [["panel", false]]);
    panel
      .render(null, { sessionId: "demo", width: 400, active: true })
      .flat(Infinity)
      .find((item) => item?.text === "Actualiser")
      .onPress();
    await Promise.all(pending);
    assert.deepEqual(methods, [
      ["panel", false],
      ["panel", true],
    ]);
    for (const label of ["Alpha", "Beta", "2 quotas", "Example API"])
      assert.ok(view.includes(label), label);
  });
