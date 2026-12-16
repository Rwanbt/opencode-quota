import { execSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

const {
  values: { channel, profile },
} = parseArgs({ options: { channel: { type: "string" }, profile: { type: "string" } } });
const env = process.env;
const home = homedir();
const base =
  process.platform === "win32"
    ? env.APPDATA
    : process.platform === "darwin"
      ? join(home, "Library", "Application Support")
      : env.XDG_DATA_HOME || join(home, ".local", "share");
const channels = {
  dev: "rune-opencode",
  stable: "rune-opencode.stable",
  beta: "rune-opencode.beta",
  debug: "rune-opencode.debug",
};
function runeDirectory() {
  if (profile && !channel) return resolve(profile);
  if (!base || profile || env.RUNE_DIRS_ROOT)
    throw Error("Specify --profile with the exact Rune data directory only.");
  if (channel && Object.hasOwn(channels, channel)) return join(base, channels[channel]);
  const found = Object.values(channels)
    .map((name) => join(base, name))
    .filter((path) => existsSync(path));
  if (channel !== undefined || found.length !== 1)
    throw Error("Choose --channel stable, beta, dev or debug, or use --profile PATH.");
  return found[0];
}
const target = join(runeDirectory(), "plugins", "opencode-quota");
const root = import.meta.dirname;
const backend = join(root, "node_modules", "@slkiser", "opencode-quota", "dist");
if (!existsSync(join(root, "backend.tgz")))
  throw Error("Run the installer from the extracted Rune release ZIP.");
execSync("npm install --ignore-scripts --no-audit --no-fund --omit=dev", {
  cwd: root,
  stdio: "inherit",
});
const { getOpencodeRuntimeDirs } = await import(
  "./node_modules/@slkiser/opencode-quota/dist/lib/opencode-runtime-paths.js"
);
const { getPluginSpecFromEntry } = await import(
  "./node_modules/@slkiser/opencode-quota/dist/lib/config-file-utils.js"
);
const { parse, modify, applyEdits } = await import("jsonc-parser");
const { configDir } = getOpencodeRuntimeDirs();
const configs = ["opencode.jsonc", "opencode.json"].map((name) => join(configDir, name));
if (!env.OPENCODE_CONFIG && configs.every((path) => existsSync(path)))
  throw Error("Select the active config via OPENCODE_CONFIG.");
const config = env.OPENCODE_CONFIG || configs.find((path) => existsSync(path)) || configs[0];
const settings = join(configDir, "opencode-quota", "quota-toast.jsonc");
function prepare(path, change) {
  const original = existsSync(path) ? readFileSync(path, "utf8") : null;
  const text = original ?? "{}\n";
  const errors = [];
  const data = parse(text, errors, { allowTrailingComma: true });
  if (errors.length || !data || typeof data !== "object" || Array.isArray(data))
    throw Error("Invalid configuration: " + path);
  const edit = change(data);
  if (!edit) return () => {};
  const result = applyEdits(
    text,
    modify(text, ...edit, { formattingOptions: { insertSpaces: true, tabSize: 2 } }),
  );
  return () => {
    if (original !== null)
      writeFileSync(path + "." + Date.now() + ".bak", original, { flag: "wx", mode: 0o600 });
    writeFileSync(path, result, { mode: 0o600 });
  };
}
const spec = backend.replaceAll("\\", "/");
const saveConfig = prepare(config, (data) => {
  const entries = data.plugins ?? [];
  if (!Array.isArray(entries)) throw Error("Expected a plugins array");
  for (const item of [...entries, ...(data.plugin ?? [])]) {
    const value = getPluginSpecFromEntry(item)?.replaceAll("\\", "/");
    if (value !== spec && value?.includes("opencode-quota"))
      throw Error("Remove the previous quota plugin entry before installing: " + config);
  }
  if (!entries.some((item) => getPluginSpecFromEntry(item)?.replaceAll("\\", "/") === spec))
    return [["plugins", -1], spec];
});
const saveSettings = prepare(settings, (data) => {
  if (data.guiBackgroundRefresh?.enabled !== true)
    return [["guiBackgroundRefresh", "enabled"], true];
});
mkdirSync(join(configDir, "opencode-quota"), { recursive: true });
mkdirSync(target, { recursive: true });
for (const name of ["init.js", "palette.js", "plugin.toml"])
  copyFileSync(join(root, "opencode-quota", name), join(target, name));
saveSettings();
saveConfig();
console.log(
  "Installed in",
  target,
  "using",
  config,
  ". Keep this release folder and restart Rune.",
);
