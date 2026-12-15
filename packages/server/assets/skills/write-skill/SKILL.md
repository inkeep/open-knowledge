---
name: openknowledge-write-skill
description: "Use when the user wants to create, author, write, or design a new Agent Skill (a SKILL.md) for an OpenKnowledge brain or for their own AI tools, including requests like 'help me write a skill', 'make a skill that…', 'turn this workflow into a skill', or improving an existing skill's triggering and discipline. Also use when capturing reusable agent guidance that should live as a skill rather than a one-off prompt. Covers choosing where it lives (a brain, or Global for all the user's own work), authoring inside a plugin or skills-distribution repo (write in the repo's own layout, never install), the SKILL.md frontmatter contract, progressive-disclosure structure, evaluating the skill, and making it available to the user's AI tools."
compatibility: "OpenKnowledge Cloud. Uses the `openknowledge-cloud` command, or an OpenKnowledge MCP connection when the command is unavailable."
metadata:
  author: "Inkeep"
  repository: "https://github.com/inkeep/openknowledge-plugins"
---

# Writing an OpenKnowledge skill

You are helping the user author an **Agent Skill**: a `SKILL.md` file (plus
optional `references/` and `scripts/`) that teaches an AI agent how to do a
recurring task. A skill is an ordinary folder of files. In an OpenKnowledge
brain it lives at `.agents/skills/<name>/`, and everyone who works in the brain
gets it.

Skills earn their keep by being **recognized at the right moment** and **followed
faithfully**. Most of the craft is in two places: a `description` that triggers
reliably, and a body short and concrete enough that the agent actually does what
it says. Work the stages below in order, but jump to where the user already is.

## How to reach the brain

Use the `openknowledge-cloud` command and pass the brain on every call
(`openknowledge-cloud --brain <scope/name> ...`; `openknowledge-cloud brains`
lists them). The command offers every operation the steps below name. When it
is missing or cannot reach the brain, use an OpenKnowledge MCP connection's
tools of the same names. Connections differ in which operations they offer, so
check the tools yours lists. When a step needs an operation your route lacks or refuses, say so and point the user
to Skills Studio in the OpenKnowledge app, which finds, imports and updates
skills. `exec` runs a shell command against the brain's files: check its
`wrote` and `error` fields, not only the exit code.

## Stage 1: Capture intent and classify the skill

**Gate: does this already exist? Check BEFORE you build.**

- List the brain's skills with `skills` `list`, which answers a page at a
  time: pass each page's `nextCursor` back as `cursor` until it is `null`,
  since a skill missing from one page can be on the next. Read a likely match
  with `exec` (`cat` on its `path`). For Global skills, list `~/.agents/skills/`.
- When the task sounds reusable beyond this brain, search public skills with
  `skill_registry` `search`, using 2-4 trigger words from the user's request
  plus the domain or tool name, and read the strongest descriptions.
- To reuse a public skill, import it with `skills` `import`: `source` is a
  skills.sh skill-page URL such as `https://www.skills.sh/<owner>/<repo>/<skill>`
  (the middle segment is the REPO, not a literal `skills`) or GitHub
  `owner/repo`, and `skill` is its name. An imported skill keeps its source, so
  `reimport` can update it later.

If an existing or public skill covers most of it, STOP and **recommend reuse**:
a near-duplicate with overlapping triggers mis-fires and dilutes both. If a
public skill is close but not exact, decide WITH the user whether to import and
adapt it, or write a narrower companion whose `description` explicitly hands
off to it. Build a new skill only when it is genuinely distinct. Tell the user
what you checked, what matched, and why reuse, import, adapt or a new skill is
the right next step, before drafting anything. If the registry is unreachable,
say so plainly and continue with the check of existing skills.

Ask only what you can't infer:

- **What recurring task** should this skill handle? Get one concrete example.
- **Skill type**, because it sets how much rigor to apply:
  - **Reference / technique** (most skills): "how to do X." Prose body, examples.
  - **Discipline**: enforces a behavior the agent tends to skip under pressure
    (e.g. "always write a failing test first"). These need the RED baseline and
    pressure-testing in Stages 4 to 6; reference skills don't.
- **Degrees of freedom** (calibrate body precision to task fragility):
  *high* (free prose, judgment tasks), *medium* (parameterized steps), *low*
  (a fixed `scripts/` command, when any deviation breaks the result). Don't
  over-specify a judgment task or under-specify a fragile one.

## Stage 2: Decide where it lives (never infer silently)

| Where | Folder | Who gets it |
| --- | --- | --- |
| **A brain** | `.agents/skills/<name>/` in that brain | everyone who works in the brain |
| **Global** | `~/.agents/skills/<name>/` on their computer, as plain local files | only this user, in the AI tools that read that folder or link to it (Stage 8) |

Default heuristic: the task is specific to one brain's work → **that brain**;
"for all my work" → **Global**; otherwise ask one question. State the
choice and its consequence before writing.

**Developing a skills repo or plugin? Then neither applies.** If the repo you
are working in is itself a skill *distribution* (a plugin with a
`.claude-plugin/` manifest or marketplace listing, or a catalog repo that
shelves skills as `skills/<name>/` for others to import), the skill you are
authoring is a **product of that repo**, not an installation into it. Write it
in the repo's own layout, beside its sibling skills, following the format the
repo already uses. Do **not** place it under `.claude/skills/` or
`.agents/skills/` there: consumers get it by installing the plugin or importing
from the repo. If you are unsure whether the repo is a distribution or a
consumer, ask; writing to the wrong place ships a skill nobody can find.

## Stage 3: Plan the contents

- **Body** = the durable, reusable instructions, under ~500 lines. If it's
  growing past that, move depth into `references/<topic>.md` (loaded only when
  needed) and point at it from the body by its relative path. Keep references
  **one level deep**.
- **Do NOT include**: a README/CHANGELOG/QUICK_REFERENCE, install instructions
  for the skill itself, version histories, or anything host-specific. The skill
  is the instructions, not documentation about the instructions.
- For a **discipline** skill, plan the failure mode you're correcting and how
  you'll prove the skill fixes it (Stage 4).

## Stage 4: RED baseline (discipline skills only)

Before writing the skill, run the scenario WITHOUT it and capture what the agent
does wrong, verbatim, including its rationalizations ("the test is trivial so I
skipped it"). Those rationalizations are the exact loopholes the skill body must
close. Run the scenario in a fresh agent session with the skill absent (a new
chat, a sub-agent, or a second terminal) and keep the transcript; if you have no
way to run it clean, reason through the baseline with the user instead. Skip this
stage for plain reference skills.

## Stage 5: Draft the skill

**In a brain**, create the skill and its frontmatter with `skills` `update`
(`name`, plus `frontmatter` carrying `description`). When the skill does not
exist yet, this creates `.agents/skills/<name>/SKILL.md` with an empty body.
Then write the body and each depth file with one `exec` call per file. Name
only the file in the brain command and pass the text as standard input, so no
shell parses the text. On the command, the brain command is one quoted argument
after `exec -i`, and the text comes from a local file:

```sh
openknowledge-cloud --brain <scope/name> exec -i 'cat >> .agents/skills/<name>/SKILL.md' < body.md
openknowledge-cloud --brain <scope/name> exec -i 'mkdir -p .agents/skills/<name>/references && cat > .agents/skills/<name>/references/<topic>.md' < topic.md
```

On an MCP connection, put the brain command in `command` and the text in
`stdin`.

To change the body later, read the file first and then replace it. To rename a
skill, move its folder with `mv` through `exec`, set `name` in its SKILL.md to
the new folder name, then remove each Stage 8 link under the old name and make
it again under the new one. To delete one, remove its
folder and every link to it.

**A Global skill** is plain local files: write
`~/.agents/skills/<name>/SKILL.md` and its depth files with your ordinary file
tools.

Frontmatter contract (an agent's loader skips a skill whose frontmatter it
cannot read):
- `name`: lowercase letters, digits, single hyphens; ≤64; **equals the folder name**.
- `description`: **≤1024 chars, no XML or angle-bracket tags**. See Stage 7.
- Add other keys only when the skill needs them.

Write the body as direct instructions to the agent (imperative, second person),
concrete over abstract. `references/` and `scripts/` are the conventional homes
for depth files, and every path stays inside the skill folder.

## Stage 6: GREEN eval + refactor

Re-run the scenario WITH the skill. For a discipline skill, **pressure-test**:
combine 2 or 3 pressures (time, authority, sunk cost) and confirm the agent still
follows the rule, then patch any loophole and re-test (`references/pressure-testing.md`).
For a reference skill, confirm the agent now does the task correctly and the body
isn't longer than it needs to be. Cut anything the agent already knows.

## Stage 7: Optimize the description (this is what makes the skill fire)

The `description` is the **only** thing the agent sees when deciding whether to
load the skill. Get it right (`references/description-optimization.md`):
- **Triggers, not a summary.** Say WHEN to use it, in the user's words and
  phrasings, NOT a recap of the body. Summarizing the workflow in the
  description makes the agent follow the description and skip the body.
- **Concrete and a little pushy** to fight under-triggering: name the situations,
  verbs, and phrasings that should activate it.
- Sanity-check against near-miss queries: phrasings that SHOULD trigger it and
  adjacent ones that should NOT.

## Stage 8: Make it available to the user's AI tools

A brain skill in `.agents/skills` is available to every agent that reads that
folder or reaches the brain through OpenKnowledge. An AI tool that reads only
its own folder, such as Claude Code (`.claude/skills`), needs a link to it,
made with `exec`, not a copy, because a copy drifts from the original:

```sh
mkdir -p .claude/skills && ln -s ../../.agents/skills/<name> .claude/skills/<name>
```

A Global skill reaches only the AI tools that read `~/.agents/skills`, and
OpenKnowledge Cloud's MCP connections do not serve it. Link it into another
tool's personal skills folder with your ordinary file tools, such as Claude
Code's:

```sh
mkdir -p ~/.claude/skills && ln -sn ~/.agents/skills/<name> ~/.claude/skills/<name>
```

If `~/.claude/skills/<name>` already resolves to this skill, leave it. If it
holds anything else, tell the user and do not link over or into it.

Skills Studio in the OpenKnowledge desktop app lists the brain's skills and the
Global ones; on the web it lists only the current brain's.

**Lifecycle.** An imported skill updates from its source with `skills`
`reimport` (check with `get_upstream` first) and goes back to its recorded version
with `revert`. Both overwrite local edits, so run them only when the user asks.
A brain skill's files keep their history. `versions` `lookup_document`
with the file's full path as `path` (such as `.agents/skills/<name>/SKILL.md`)
returns its `id`; pass that as `documentId` to `list_document`, which lists
who changed it and when, and to `restore_document`, which makes an earlier
version current again. A file stored as an upload, such as an image, is not a
document: `read_asset` with its `path` returns its `assetId`, for `list_asset`
and `restore_asset`.

## Reminders

- Prefer ONE good skill over many overlapping ones; split only when triggers diverge. (The Stage 1 gate is where you ENFORCE this: don't leave overlap to discover later.)
- Where it lives is the only placement decision: don't fold harness, format or toolchain assumptions into it, and link a skill into other AI tools' folders rather than scattering copies.
- Ground claims about how skills behave in this guide or the tool descriptions; don't assert system facts from assumption.
- Avoid blanket ALWAYS/NEVER rules without a stated reason; they read as noise and
  get ignored. Explain the why.
- A skill that ships executable `scripts/` is projected verbatim into another
  agent's trust domain: only include scripts the user has reviewed.
