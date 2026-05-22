# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Run
```bash
node agent.mjs
```
Requires `ANTHROPIC_API_KEY` environment variable. Without it, shows usage message and exits.
No build step, no test suite.

## Architecture
Single-file agent that wraps the Anthropic Messages API with these optimization patterns:

- **Prompt caching**: System prompt frozen at top with `cache_control`; dynamic context (dates) injected into messages, not system
- **Streaming**: All requests use `client.messages.stream()` + `finalMessage()` to avoid HTTP timeouts
- **Adaptive thinking**: `thinking: {type: "adaptive", display: "summarized"}` on Opus 4.7
- **Tool dispatch**: `executeTool()` uses switch/case, not if/else chains; each tool returns JSON string
- **Compaction**: Long conversations route through `client.beta.messages.create()` with `compact-2026-01-12`

Key rules baked into this code:
- Never put timestamps/UUIDs in system prompt (invalidates cache)
- Never change tool list mid-session (tools render at position 0)
- Always append full `response.content`, not just text (compaction blocks must round-trip)
- Use typed SDK exceptions (`Anthropic.RateLimitError`, etc.), not string matching
