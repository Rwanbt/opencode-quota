#!/usr/bin/env bash
set -euo pipefail
out="$PWD/package-artifacts"
mkdir -p "$out"
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
npm pack --ignore-scripts --silent --pack-destination "$stage"
mv "$stage"/*.tgz "$stage/backend.tgz"
cp rune/install.mjs LICENSE docs/readme/rune-install.md "$stage/"
mkdir "$stage/opencode-quota"
cp rune/opencode-quota/{init.js,palette.js,plugin.toml} "$stage/opencode-quota/"
node --input-type=module - "$stage" <<'JS'
import {writeFileSync} from "node:fs";
import pkg from "./package.json" with {type:"json"};
writeFileSync(process.argv[2]+"/package.json",JSON.stringify({
  private:true, type:"module", dependencies:{
    [pkg.name]:"file:backend.tgz",...pkg.peerDependencies,"@opentui/core":"0.5.10","@opentui/solid":"0.5.10","jsonc-parser":pkg.dependencies["jsonc-parser"]
  }
}));
JS
(cd "$stage" && zip -Xqr rune.zip backend.tgz package.json install.mjs LICENSE rune-install.md opencode-quota)
mv "$stage/rune.zip" "$out/opencode-quota-rune.zip"
