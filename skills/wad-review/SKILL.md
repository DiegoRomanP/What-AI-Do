---
name: wad-review
description: Read-only review of recent traces for the current project via mcp-what-ai-do MCP tools, returning at most one highest-impact evidence-backed recommendation.
---

# Review the current project traces (read-only)

Inspect recent traces without creating, editing, or deleting any files or proposals.

## Steps

1. Call `prepare_improvement` (read-only) with `{ workspaceRoot: "<absolute project root>", focus?: "<optional focus>" }`.
2. Optionally inspect specific sessions with `get_session_events` and check existing proposals with `list_proposals`.
3. Open relevant project files read-only to confirm root cause.
4. Return exactly **one** highest-impact recommendation (or **no justified improvement** if evidence is insufficient):
   - **What**: concrete project-scoped improvement.
   - **Evidence**: real `sessionId`, `eventIds`, and file paths or commands.
   - **Root cause**: facts vs hypotheses.
   - **Suggested changes**: files and actions.
   - **Verification**: how to confirm improvement in subsequent sessions.
