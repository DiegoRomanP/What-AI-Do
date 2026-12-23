# Improvement Loop Architecture

The server supplies verified facts from SQLite; the user's MCP agent reads the repository and writes evidence-backed proposals.

## Data Model

Table `proposals` in the active trace database: `<projectRoot>/.what-ai-do/traces.db` with project scope, `~/.what-ai-do/traces.db` otherwise. `--db`, `WHAT_AI_DO_DB`, and `WHAT_AI_DO_HOME` override it. Schema and transitions live in `src/improvement/schema.ts`.

States: `proposed -> approved -> applied -> verified`, or `rejected`.

- **Human-only transitions:** `proposed -> approved`, and `rejected` from `proposed`, `approved`, or `applied` (viewer `PATCH /api/proposals/:id` or CLI `proposals approve|reject`).
- **Agent-only transitions:** `approved -> applied -> verified` (MCP `update_proposal`).

## MCP Tools & Budget

- `prepare_improvement` (read-only): strictly scoped to `workspaceRoot`, returns sessions, original prompt, metrics, severity-ordered findings with `eventIds`, top implicated files, previous proposals, instructions, and schema. Hard-capped at **10,240 bytes UTF-8** with omitted counts reported.
- `save_proposal`: validates `ProposalInputSchema`, checks session/event ownership against `workspaceRoot`, and enforces relative path containment inside `workspaceRoot`.
- `list_proposals` (read-only): lists proposals scoped by `workspaceRoot` and optional `status`.
- `update_proposal`: agent transitions only; `verified` requires at least one session after `appliedAt` and records `metricDelta`.

## REST Endpoints

Implemented in `src/server/proposalRoutes.ts`:

- `GET /api/proposals?workspaceRoot=&status=`
- `GET /api/proposals/:id`
- `PATCH /api/proposals/:id` (human actor only)

## Security Boundaries

- Trace content in briefs is redacted via `redactSecrets` and explicitly labeled as untrusted data.
- The server never writes files inside the user's project.
