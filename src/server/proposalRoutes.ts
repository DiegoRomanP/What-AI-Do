import { ProposalStatusSchema } from "../improvement/schema";
import { listProposals, ProposalServiceError, transitionProposal } from "../improvement/service";
import type { TraceBus } from "../store/bus";
import type { TraceStore } from "../store/sqlite";

export interface ProposalRouteContext {
  store: TraceStore;
  bus: TraceBus;
  url: URL;
  req: Request;
}

export async function handleProposalRoutes({ store, url, req }: ProposalRouteContext): Promise<Response | null> {
  const { pathname } = url;

  if (pathname === "/api/proposals") {
    if (req.method !== "GET") {
      return Response.json({ error: "Method not allowed" }, { status: 405 });
    }
    const workspaceRoot = url.searchParams.get("workspaceRoot") || undefined;
    const rawStatus = url.searchParams.get("status");
    let status = undefined;
    if (rawStatus) {
      const parsed = ProposalStatusSchema.safeParse(rawStatus);
      if (!parsed.success) {
        return Response.json({ error: `Invalid proposal status: ${rawStatus}` }, { status: 400 });
      }
      status = parsed.data;
    }
    return Response.json({ proposals: listProposals(store, workspaceRoot, status) });
  }

  const match = pathname.match(/^\/api\/proposals\/([^/]+)$/);
  if (!match) return null;

  const id = decodeURIComponent(match[1]);

  if (req.method === "GET") {
    const proposal = store.getProposal(id);
    if (!proposal) {
      return Response.json({ error: "Proposal not found" }, { status: 404 });
    }
    return Response.json(proposal);
  }

  if (req.method === "PATCH") {
    let body: { status?: unknown; note?: unknown };
    try {
      body = (await req.json()) as { status?: unknown; note?: unknown };
    } catch {
      return Response.json({ error: "Invalid JSON body" }, { status: 400 });
    }
    const parsedStatus = ProposalStatusSchema.safeParse(body.status);
    if (!parsedStatus.success) {
      return Response.json({ error: "Invalid or missing status" }, { status: 400 });
    }
    const note = typeof body.note === "string" ? body.note : undefined;
    try {
      const updated = transitionProposal(store, id, parsedStatus.data, "human", note);
      return Response.json(updated);
    } catch (err) {
      if (err instanceof ProposalServiceError) {
        const status = err.code === "NOT_FOUND" ? 404 : 400;
        return Response.json({ error: err.message, code: err.code }, { status });
      }
      throw err;
    }
  }

  return Response.json({ error: "Method not allowed" }, { status: 405 });
}
