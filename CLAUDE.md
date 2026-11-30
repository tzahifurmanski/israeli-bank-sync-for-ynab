# CLAUDE.md

The rules for changing this repository are in [AGENTS.md](AGENTS.md), the one rule file for every
coding agent. Claude Code loads it through the import on the next line; a reader who opens this
file directly should read AGENTS.md.

@AGENTS.md

## Claude Code only

- Keep the import above. The automated review (`.github/workflows/claude-code-review.yml`) tells Claude to read this file and checks a change against it, and the import is what brings the rules in.
- Put a rule in AGENTS.md, never here, unless it applies to Claude Code alone.
- Claude Code reads the MCP servers from `.mcp.json` (a copy of `.mcp.json.example`, gitignored) or `claude mcp add`; the snippets are in the README's "For AI agents" section and in [docs/agents.md](docs/agents.md).
