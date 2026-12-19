# @inkeep/openknowledge

[OpenKnowledge](https://openknowledge.com) is a local-first, agent-friendly Markdown knowledge base with a rich editor. It is available as a desktop app for **macOS, Windows, and Linux**, or as the same local web app served from your terminal.

This package installs the cross-platform `openknowledge` CLI and bundles the web app. Use it on Linux, Windows, macOS, an Intel Mac, or a server. The macOS desktop app currently requires Apple silicon, so Intel Mac users should use this CLI and the web app.

## Install the CLI

The examples below require [Node.js 24.2+](https://nodejs.org). They use `openknowledge` (Stable). For the Beta desktop app, use `openknowledge-beta`.

Install from npm with `npm install -g @inkeep/openknowledge`, or `npm install -g @inkeep/openknowledge@beta` for the Beta release. The npm package installs only `openknowledge`, which runs as Stable unless you set `OPENKNOWLEDGE_CHANNEL=beta`; `openknowledge-beta` comes with the Beta desktop app.

To build from source, follow the [development setup](https://github.com/inkeep/openknowledge/blob/main/CONTRIBUTING.md#development-setup). In the examples below, replace `openknowledge` with `node /path/to/repo/packages/cli/dist/cli.mjs`.

From v1.0.0 onward, stored brain data is preserved and migrated across updates, while CLI flags, `--json` output shapes, and MCP tool schemas are in beta during early v1 (including on Stable) and may change across 1.x releases (called out in release notes).

## Quick start

In an existing Markdown folder, create a local brain and start the web editor.

```bash
openknowledge brains create_local --op.source existing --op.folder .
openknowledge start
```

Open the editor URL printed in the terminal. Local interactive sessions open the browser automatically.

- `openknowledge <file.md>`: open a Markdown file in the editor. A file inside a brain needs the desktop app or that brain's running editor, and the output names the brain root it resolved (pass `--brain <dir>` to name one yourself). A file in no brain opens in a session of its own.
- `openknowledge --help`: list available commands.

## Connect an AI tool

Configure your tool to run `openknowledge mcp` as a local MCP server.

## Remove OpenKnowledge

To preview uninstalling OpenKnowledge from this computer and cleaning up a specific folder, run `openknowledge uninstall --dry-run --brain-path <path>`. Repeat `--brain-path` for each folder. Cleanup removes folder settings and pre-upgrade Git history maintained by OpenKnowledge; if another edition is actively serving a selected folder, stop it from that edition first.

Run `openknowledge uninstall` to remove this edition's Start at login registration, credentials, editor MCP configs and app data from this computer while leaving other editions' running servers untouched. It keeps your Markdown files. `openknowledge-beta uninstall` also deletes the Beta app's brain databases and keeps their backups. Add `--dry-run` to see what it will remove first. The CLI stays installed. Follow the printed instructions to remove it.

## License

[GPL-3.0-or-later](https://github.com/inkeep/openknowledge/blob/main/LICENSE).
