# Rune installation (Windows, macOS and Linux)

Install Node.js 24 with npm, then close Rune and OpenCode. Download
`opencode-quota-rune.zip` from [GitHub Releases](https://github.com/Rwanbt/opencode-quota/releases)
and extract it into a **permanent**, user-owned folder. Open PowerShell (Windows)
or Terminal (macOS/Linux) in the folder containing `install.mjs` and run:

```sh
node install.mjs
```

The installer selects a single existing profile. If necessary, run
`node install.mjs --channel stable` (or `beta`, `dev`, `debug`).
For custom profiles use `node install.mjs --profile "FULL PATH"` pointing
to the data directory containing the plugins folder.

| OS | Default dev profile |
| --- | --- |
| Windows | `%APPDATA%\rune-opencode` |
| macOS | `~/Library/Application Support/rune-opencode` |
| Linux | `$XDG_DATA_HOME/rune-opencode` or `~/.local/share/rune-opencode` |

Other channels append .stable, .beta or .debug. The installer copies the panel to
`plugins/opencode-quota` there and downloads runtime dependencies via npm.
It registers the bundled server's absolute dist directory in OpenCode 2's global
plugins array and enables background quota refresh (provider requests every five
minutes or less frequently). Remove any older quota registration first.
Global config defaults to `~/.config/opencode`; XDG_CONFIG_HOME, OPENCODE_CONFIG_DIR
and OPENCODE_CONFIG are supported. Modified configuration files get timestamped
.bak copies beside them. Keep these private.

Restart Rune, enable OpenCode Quota and open a session. Click Quota beside Context.
For updates, move the old release folder aside, extract to the same path and rerun the installer. To uninstall,
close Rune, remove the added plugins entry and restore the previous
`opencode-quota/quota-toast.jsonc` setting, then remove the panel and release folders.
