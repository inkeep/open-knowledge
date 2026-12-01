# Changelog

Earlier history is not recorded here.

## 2026-12-01 — inkeep/agents-private#12256

The research status follows the Knowledge base pack’s research skill and research-log template. The installation guidance follows the skill-home order in `resolveDefaultSkillHomeRel` (`public/open-knowledge/packages/server/src/in-place-skills.ts`) and the folder and editor checks in `public/open-knowledge/packages/server/src/seed/install-pack-skill.ts`. The recovery step follows the no-folder note in `public/open-knowledge/packages/cli/src/commands/seed.ts`, because Claude Code reads project skills from `.claude/skills/` and not from `.agents/skills/` (https://code.claude.com/docs/en/skills; anthropics/claude-code#31005 still open on 2026-12-01).
