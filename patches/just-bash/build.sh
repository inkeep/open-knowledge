#!/usr/bin/env bash
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
mode="${1:-write}"
case "$mode" in write|--check) ;; *) echo "usage: build.sh [--check]" >&2; exit 2 ;; esac
running=$(node -p process.versions.node)
if [ "$mode" = --check ]; then
  recorded=$(node -p "require('$here/embedded.json').tools.node")
  [ "$running" = "$recorded" ] || { echo "build.sh --check needs Node $recorded, the version embedded.json records, found $running: check on that version, or run build.sh on the Node in .node-version to rebuild both files with it" >&2; exit 1; }
else
  pinned=$(tr -d '[:space:]' < "$here/../../.node-version")
  [ "$running" = "$pinned" ] || { echo "build.sh needs Node $pinned from .node-version, found $running: embedded.json records the Node version that built it" >&2; exit 1; }
fi
export GIT_LFS_SKIP_SMUDGE=1
series="$here/series.json"
upstream=$(node -p "require('$series').upstream")
base=$(node -p "require('$series').base")
patches=$(node -e "for (const p of require('$series').patches) console.log(p.file)")
hash=$(cd "$here" && cat series.json $patches | shasum -a 256 | cut -d' ' -f1)
tarball="just-bash-${hash:0:12}.tgz"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
mkdir "$work/bin"
corepack enable --install-directory "$work/bin" pnpm
export PATH="$work/bin:$PATH"
git clone --quiet "$upstream" "$work/src"
git -C "$work/src" checkout --quiet "$base"
for patch in $patches; do
  git -C "$work/src" apply --3way --whitespace=nowarn "$here/$patch"
  echo "applied $patch"
done
(cd "$work/src" && corepack pnpm install --frozen-lockfile >/dev/null)
mkdir "$work/meta"
(
  cd "$work/src/packages/just-bash"
  cp package.json "$work/original.json"
  node <<'NODE'
const fs = require('node:fs');
const manifest = require('./package.json');
let index = 0;
for (const [key, command] of Object.entries(manifest.scripts)) {
  if (key.startsWith('build:')) {
    manifest.scripts[key] = command.replace(/(^|&& )esbuild /g,
      (_, prefix) => `${prefix}esbuild --metafile=../../../meta/${index++}.json `);
  }
}
fs.writeFileSync('package.json', JSON.stringify(manifest));
NODE
  corepack pnpm build >/dev/null
  mv "$work/original.json" package.json
  corepack pnpm pack --pack-destination "$work/out" >/dev/null
)
built=$(ls "$work"/out/*.tgz)
node -e 'const fs = require("node:fs"); const bytes = fs.readFileSync(process.argv[1]); bytes[9] = 3; fs.writeFileSync(process.argv[1], bytes);' "$built"
pnpm_version=$(cd "$work/src" && corepack pnpm --version)
node "$here/../../.github/scripts/release-archive.mjs" "$work" "$built" "$base" "$hash" "$pnpm_version" > "$work/embedded.json"
consumer="$work/consumer"
mkdir -p "$consumer/node_modules/just-bash"
tar -xzf "$built" -C "$consumer/node_modules/just-bash" --strip-components=1
for dependency in "$work/src/packages/just-bash/node_modules/"*; do ln -s "$dependency" "$consumer/node_modules/"; done
printf '%s\n' 'import type * as Root from "just-bash";' 'import type * as Browser from "just-bash/browser";' 'export type Entries = [typeof Root, typeof Browser];' > "$consumer/probe.ts"
printf '%s\n' '{"compilerOptions":{"strict":true,"noEmit":true,"skipLibCheck":false,"module":"nodenext","moduleResolution":"nodenext","target":"es2022","types":["node"]},"files":["probe.ts"]}' > "$consumer/tsconfig.json"
(cd "$work/src/packages/just-bash" && corepack pnpm exec tsc -p "$consumer/tsconfig.json") || { echo "the packed declarations do not type-check from a consumer of just-bash and just-bash/browser" >&2; exit 1; }
if [ "$mode" = --check ]; then
  [ -f "$here/$tarball" ] || { echo "missing $tarball: run build.sh" >&2; exit 1; }
  want=$(shasum -a 256 "$here/$tarball" | cut -d' ' -f1)
  got=$(shasum -a 256 "$built" | cut -d' ' -f1)
  [ "$want" = "$got" ] || { echo "$tarball does not match a rebuild of the queue ($got)" >&2; exit 1; }
  echo "$tarball matches a rebuild of the queue"
  cmp -s "$work/embedded.json" "$here/embedded.json" || { echo "embedded.json does not match a rebuild of the queue" >&2; exit 1; }
  echo "embedded.json matches a rebuild of the queue"
else
  rm -f "$here"/just-bash-*.tgz
  cp "$built" "$here/$tarball"
  cp "$work/embedded.json" "$here/embedded.json"
  echo "wrote patches/just-bash/$tarball and patches/just-bash/embedded.json; point packages/server's just-bash dependency at $tarball and run bash patches/just-bash/build.sh --check"
fi
