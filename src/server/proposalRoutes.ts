import type { TraceBus } from "../store/bus";
import type { TraceStore } from "../store/sqlite";

export interface ProposalRouteContext {
  store: TraceStore;
  bus: TraceBus;
  url: URL;
  req: Request;
}

export async function handleProposalRoutes(_ctx: ProposalRouteContext): Promise<Response | null> {
  return null;
}
