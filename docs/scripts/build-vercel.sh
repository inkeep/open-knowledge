set -euo pipefail

corepack=(npx --yes corepack@0.35.0)
rm -rf .next/cache/turbopack
node src/lib/static-script-policy-build.mjs prepare
"${corepack[@]}" enable pnpm --install-directory node_modules/.bin
"${corepack[@]}" pnpm run generate:code-pages
"${corepack[@]}" pnpm exec turbo run build --filter=@inkeep/openknowledge-docs --cache=local:rw
node src/lib/static-script-policy-build.mjs finalize /docs/changelog /docs/get-started/quickstart
