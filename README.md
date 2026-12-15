> [!NOTE]
> This repo and the [docs](https://openknowledge.ai/docs) are on upcoming V1; stable desktop app downloads and the website remain on v0. For v0 docs and source, see the [`v0` branch](https://github.com/inkeep/openknowledge/tree/v0) and [v0 docs](https://github.com/inkeep/openknowledge/tree/v0/docs/content).

<p>
  <a  href="https://openknowledge.ai"><picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/ok-wordmark-dark.svg">
    <img src="assets/ok-wordmark.svg" alt="OpenKnowledge" width="260">
  </picture></a>
</p>

<p>
<b>OpenKnowledge</b> is a Markdown editor for knowledge bases, wikis, specs, and notes. Use a local brain for free, or <a href="https://app.openknowledge.com">collaborate in the cloud</a>.

</p>

<div >
  <a href="https://openknowledge.ai">website</a>
  <span>&nbsp;&nbsp;•&nbsp;&nbsp;</span>
  <a href="https://openknowledge.ai/download">desktop app (v0)</a>
  <span>&nbsp;&nbsp;•&nbsp;&nbsp;</span>
  <a href="https://openknowledge.ai/docs">docs (v1)</a>
  <span>&nbsp;&nbsp;•&nbsp;&nbsp;</span>
  <a href="https://x.com/OpenKnowledge">𝕏</a>
  <span>&nbsp;&nbsp;•&nbsp;&nbsp;</span>
  <a href="https://discord.gg/VRKk2EaGHN">discord</a>
</div>

<br/>

<img
  src="assets/hero.webp"
  alt="OpenKnowledge editor with an AI agent drafting a launch recap"
  width="100%"
  style="border-radius: 10px"
/>

# Features

Highlights:
- Full true **WYSIWYG** so that editing markdown files feels like editing a Google Doc or Notion page. 
- **Desktop app** (macOS, Windows, Linux) and **web UI** with file navigator, search, tabs, graph wiki link viewer, and more. 
- Integrated **side-by-side AI-editing** with **Claude, Codex, OpenCode, Pi and others**. Can be used with any harness/agent via MCP/CLI.
- Out-of-the-box **MCP**, **skills**, and **agentic search** for LLM Wikis, second brains, and knowledge graphs.
- **Embeddable HTML** and rich components for writing engineering specs and visualized reports.

## Install

Download the **v0 desktop app** from [openknowledge.ai/download](https://openknowledge.ai/download) (or grab an installer from the [latest release](https://github.com/inkeep/openknowledge/releases/latest)).

- **macOS** (Apple Silicon): open the DMG and drag **OpenKnowledge** to **Applications**.
- **Windows 10+** (x64 / Arm64): run the Setup installer. It installs for your user account without an admin prompt.
- **Linux** (x64 / arm64): install the deb (Debian/Ubuntu) or rpm (Fedora/RHEL) package.

### Local web editor (V1)

With the [V1 CLI](packages/cli/README.md#v1-cli) and [Node.js 24.2+](https://nodejs.org), run these commands in an existing Markdown folder to make it a local brain and start the editor.

```bash
openknowledge brains create_local --op.source existing --op.folder .
openknowledge start
```

Open the editor URL printed in the terminal. For a local interactive session, the browser opens automatically.

To run the editor from source, see [Development setup](CONTRIBUTING.md#development-setup).

## Usage

Open a folder of Markdown or MDX files, such as a codebase, wiki, or Obsidian vault. The V1 desktop app can guide you through connecting detected AI tools. With the V1 CLI, configure your MCP client to run `openknowledge mcp`.

## Contributions

The best way to contribute is a detailed [issue](https://github.com/inkeep/openknowledge/issues/new/choose): the problem you hit and how to reproduce it, or what you are trying to do. [CONTRIBUTING.md](CONTRIBUTING.md) has tips on writing one we can act on quickly.

## License

OpenKnowledge is licensed under [GNU General Public License v3.0 or later](./LICENSE), an OSI-Approved open source license.

## Community & Support

Feel free to <a href="https://github.com/inkeep/openknowledge/issues/new/choose">file an issue</a> or ask questions on the <a href="https://discord.gg/VRKk2EaGHN">Discord</a> community. We're always looking for ideas and requests.

<p>
  ⭐️ If you'd like to support this project, consider <a href="https://github.com/inkeep/openknowledge">starring the repo</a> ⭐️
</p>

<p>
  🔔 Follow us on <a href="https://x.com/OpenKnowledge">𝕏</a> for product updates. 🔔
</p>
