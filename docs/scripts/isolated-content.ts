import { cp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { type IsolatedBuild, internalCommand } from '../src/lib/isolated-build.ts';

function internalCommands(source: string, cli: string) {
  return source
    .replace(
      /(^[ \t]*|`| -- |[Rr]un |which |where |command: |mcp_servers\.)openknowledge(?:-cloud|-beta)?(?=\s|:|\]|\.cmd|$)/gm,
      `$1${cli}`,
    )
    .replace(/"openknowledge(?:-cloud|-beta)?"/g, `"${cli}"`)
    .replace(/(mcp (?:login|add) (?:--[^ ]+ [^ ]+ )?)openknowledge(?=\s|$)/gm, `$1${cli}`)
    .replace(
      /(can't find |[Rr]un |[Uu]se |[Cc]hoose |[Pp]ick |[Aa]pprove |lists |command is |[Cc]onfirm )`openknowledge(?:-cloud|-beta)?`/g,
      `$1\`${cli}\``,
    )
    .replace(
      /`openknowledge(?:-cloud|-beta)?`(?= (?:command|CLI(?! from npm)|server|entry|tools|is the command-line tool)\b)/g,
      `\`${cli}\``,
    );
}

const publicAction =
  /@inkeep\/openknowledge|openknowledge-bin|\/plugin (?:install|marketplace).*openknowledge|github\.com\/inkeep\/openknowledge(?:-plugins|\/releases)|<DownloadButton|<\/?Public(?:Install|Only)\b/;

export function isolatedContent(source: string, { cloud, site, id }: IsolatedBuild): string {
  const cli = internalCommand(id);
  const web = `No downloads or public packages are available for this environment. Use the \`${cli}\` command bundled with OpenKnowledge Internal ${id}, or [open the web app](${cloud}).`;
  const replacements = {
    local: `### Create and serve a local brain\n\nUse the CLI bundled with OpenKnowledge Internal ${id}. The commands below create a local folder brain and open its editor, not a hosted brain.`,
    uninstall: `**Back up unsynced work before uninstalling.** Even without \`--purge-content\`, uninstall deletes this internal profile's local brain databases (\`brains/\`) and edit backups (\`edit-backups/\`) under \`~/.${cli}/\`. It preserves local brain backups (\`backups/\`) unless you use \`--purge-content\`. It leaves public editions and their shared skills alone. Preview with \`${cli} uninstall --dry-run\`. Add \`--brain-path\` for each folder whose internal records and MCP connections you want to remove.`,
    windows: `On Windows this is an unpacked app, not an installer. From the folder containing \`OpenKnowledge Internal ${id}.exe\`, run \`.\\resources\\cli\\bin\\${cli}.cmd --help\` in PowerShell. Use that full command path in place of \`${cli}\` in the examples, or add the unpacked app's \`resources\\cli\\bin\` directory to this terminal's \`PATH\`.`,
    locator: `This profile keeps its folder records under \`~/.${cli}/folders/<hash>/\`. The file \`folder.json\` identifies the folder and \`.openknowledge/local/brain.internal-${id}.json\` identifies its database.`,
    profile: `OpenKnowledge Internal ${id} uses \`~/.${cli}/\` and does not migrate a public edition's home. Use a separate empty sync folder. The edition comparisons below describe public releases, not this profile.`,
  };
  const result = source
    .replace(
      /<PublicOnly internal="(uninstall|windows|locator|profile|local)">[\s\S]*?<\/PublicOnly>/g,
      (_, key: keyof typeof replacements) => replacements[key],
    )
    .replace(/<PublicOnly(?: otherwise="([^"]*)")?>[\s\S]*?<\/PublicOnly>/g, '$1')
    .replace(/<PublicInstall>[\s\S]*?<\/PublicInstall>/g, web)
    .replace(
      /^description: (?:Download|Install) the OpenKnowledge .+$/m,
      'description: Use the internal build of OpenKnowledge.',
    )
    .replace('Install the CLI, set up a brain', 'Set up a brain')
    .replace(/\[([^\]]+)\]\(https:\/\/openknowledge\.(?:ai|com)\/legal\/[^)]+\)/g, '$1')
    .replaceAll('https://openknowledge.ai/marketing-assets/ok-logo.png', `${site}/ok-logo.png`)
    .replaceAll('OpenKnowledge logo from the marketing site', 'OpenKnowledge logo')
    .replaceAll(
      'Home directory and credentials (`~/.openknowledge/`)',
      `Home directory and credentials (\`~/.${cli}/\`)`,
    )
    .replace(
      /~\/\.openknowledge\/(?=folders\/|brains\/|backups\/|edit-backups\/|logs\/|bug-reports\/)/g,
      `~/.${cli}/`,
    )
    .replace(
      /openknowledge(-cloud)? login\b(?: \[--server <url>\])?/g,
      `openknowledge$1 login --server ${cloud}`,
    )
    .replace(
      /`--server` selects the server\. Without it, .*?default OpenKnowledge server\./,
      'Use this server for this environment.',
    )
    .replace(
      /(?<![\w.@/-])(https:\/\/)?(app\.)?openknowledge\.(?:com|ai)(?![\w.-])/g,
      (_, protocol, app) => {
        const origin = app ? cloud : site;
        return protocol ? origin : new URL(origin).host;
      },
    );

  if (
    /\b(?:apt|dnf|zypper) remove openknowledge\b|openknowledge(?:-cloud|-beta)? update\b/.test(
      result,
    ) ||
    publicAction.test(result) ||
    result.includes(`${site}/download`)
  ) {
    throw new Error('Unmapped public OpenKnowledge install in isolated docs');
  }
  return internalCommands(result, cli);
}

export async function prepareIsolatedContent(root: string, build: IsolatedBuild) {
  const target = join(root, '.isolated-content');
  await rm(target, { recursive: true, force: true });
  await cp(join(root, 'content'), target, { recursive: true });
  for (const file of await readdir(target, { recursive: true })) {
    if (!/\.(?:mdx?|json)$/.test(file)) continue;
    const path = join(target, file);
    try {
      await writeFile(path, isolatedContent(await readFile(path, 'utf8'), build));
    } catch (cause) {
      throw new Error(`Could not prepare isolated docs: ${file}`, { cause });
    }
  }
}
