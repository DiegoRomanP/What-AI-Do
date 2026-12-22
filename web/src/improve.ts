import type { GraphNode } from "../../src/graph/types";
import type { ProposalRecord, ProposalStatus } from "../../src/improvement/schema";
import type { FrictionFinding, ProcessAnalysisReport } from "../../src/wad/types";
import { confirmDestructiveAction, httpErrorMessage, showToast } from "./confirmDialog";

export type ImproveTab = "findings" | "proposals";

export interface ImproveContext {
  sessionId: string | null;
  workspaceRoot: string;
}

export interface ImproveDrawerCallbacks {
  getContext: () => ImproveContext;
  onHighlightEvents: (eventIds: string[]) => GraphNode[];
  onClearHighlights: () => void;
  onClose?: () => void;
}

export function buildProposePrompt(sessionId: string, workspaceRoot: string): string {
  return `Use the mcp-what-ai-do tool prepare_improvement with sessionId "${sessionId}" and workspaceRoot "${workspaceRoot}" then save_proposal.`;
}

export function buildImplementationPrompt(proposal: ProposalRecord): string {
  const changeLines = proposal.changes.map(
    (c) => `- [${c.action}] ${c.file}: ${c.description}`,
  );
  const acceptanceLines = proposal.acceptance.map((item) => `- ${item}`);
  return [
    `Implement approved improvement proposal "${proposal.id}" (${proposal.title}).`,
    "",
    "Planned changes:",
    ...changeLines,
    "",
    "Acceptance criteria:",
    ...acceptanceLines,
    "",
    `After implementing, update proposal "${proposal.id}" to status "applied" with mcp-what-ai-do update_proposal.`,
  ].join("\n");
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function severityRank(severity: FrictionFinding["severity"]): number {
  if (severity === "high") return 0;
  if (severity === "medium") return 1;
  return 2;
}

function formatDeltaValue(value: number): string {
  if (Number.isInteger(value)) return value > 0 ? `+${value}` : String(value);
  const fixed = value.toFixed(2);
  return value > 0 ? `+${fixed}` : fixed;
}

function statusCanApprove(status: ProposalStatus): boolean {
  return status === "proposed";
}

function statusCanReject(status: ProposalStatus): boolean {
  return status === "proposed" || status === "approved" || status === "applied";
}

async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
  }
  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.setAttribute("readonly", "");
  textarea.style.position = "fixed";
  textarea.style.opacity = "0";
  document.body.appendChild(textarea);
  textarea.select();
  let ok = false;
  try {
    ok = document.execCommand("copy");
  } catch {
    ok = false;
  }
  textarea.remove();
  return ok;
}

export class ImproveDrawer {
  private root: HTMLElement;
  private callbacks: ImproveDrawerCallbacks;
  private triggerEl: HTMLElement | null = null;
  private activeTab: ImproveTab = "findings";
  private isOpen = false;
  private findingsTabBtn!: HTMLButtonElement;
  private proposalsTabBtn!: HTMLButtonElement;
  private findingsPanel!: HTMLElement;
  private proposalsPanel!: HTMLElement;
  private activeFindingId: string | null = null;
  private activeEvidenceKey: string | null = null;
  private lastAnalysis: ProcessAnalysisReport | null = null;
  private lastAnalysisError: string | null = null;
  private analysisLoading = false;
  private lastProposals: ProposalRecord[] = [];
  private lastProposalsError: string | null = null;
  private proposalsUnsupported = false;
  private proposalsLoading = false;
  private analysisRequestId = 0;
  private proposalsRequestId = 0;

  private readonly handleWindowFocus = (): void => {
    if (!this.isOpen) return;
    void this.refresh();
  };

  constructor(root: HTMLElement, callbacks: ImproveDrawerCallbacks) {
    this.root = root;
    this.callbacks = callbacks;
    this.buildShell();
    window.addEventListener("focus", this.handleWindowFocus);
  }

  private buildShell(): void {
    this.root.replaceChildren();

    const header = el("div", "improve-header");
    const titleWrap = el("div", "improve-title-wrap");
    const title = el("h2", "improve-title", "Improve");
    title.id = "improve-title";
    const subtitle = el("p", "improve-subtitle", "Evidence-backed findings & proposals");
    titleWrap.append(title, subtitle);

    const actions = el("div", "improve-header-actions");
    const refreshBtn = el("button", "icon-btn", "↻");
    refreshBtn.type = "button";
    refreshBtn.title = "Refresh analysis and proposals";
    refreshBtn.setAttribute("aria-label", "Refresh analysis and proposals");
    refreshBtn.addEventListener("click", () => void this.refresh());

    const closeBtn = el("button", "icon-btn", "✕");
    closeBtn.type = "button";
    closeBtn.title = "Close (Esc)";
    closeBtn.setAttribute("aria-label", "Close Improve panel");
    closeBtn.addEventListener("click", () => this.close());
    actions.append(refreshBtn, closeBtn);
    header.append(titleWrap, actions);

    const tablist = el("div", "improve-tabs");
    tablist.setAttribute("role", "tablist");
    tablist.setAttribute("aria-label", "Improve sections");

    this.findingsTabBtn = el("button", "improve-tab", "Findings");
    this.findingsTabBtn.type = "button";
    this.findingsTabBtn.id = "improve-tab-findings";
    this.findingsTabBtn.setAttribute("role", "tab");
    this.findingsTabBtn.setAttribute("aria-controls", "improve-panel-findings");

    this.proposalsTabBtn = el("button", "improve-tab", "Proposals");
    this.proposalsTabBtn.type = "button";
    this.proposalsTabBtn.id = "improve-tab-proposals";
    this.proposalsTabBtn.setAttribute("role", "tab");
    this.proposalsTabBtn.setAttribute("aria-controls", "improve-panel-proposals");

    this.findingsTabBtn.addEventListener("click", () => this.setTab("findings"));
    this.proposalsTabBtn.addEventListener("click", () => this.setTab("proposals"));

    tablist.addEventListener("keydown", (ev) => {
      if (ev.key === "ArrowRight" || ev.key === "ArrowLeft") {
        ev.preventDefault();
        const next: ImproveTab = this.activeTab === "findings" ? "proposals" : "findings";
        this.setTab(next);
        (next === "findings" ? this.findingsTabBtn : this.proposalsTabBtn).focus();
      } else if (ev.key === "Home") {
        ev.preventDefault();
        this.setTab("findings");
        this.findingsTabBtn.focus();
      } else if (ev.key === "End") {
        ev.preventDefault();
        this.setTab("proposals");
        this.proposalsTabBtn.focus();
      }
    });

    tablist.append(this.findingsTabBtn, this.proposalsTabBtn);

    const body = el("div", "improve-body");

    this.findingsPanel = el("div", "improve-tabpanel");
    this.findingsPanel.id = "improve-panel-findings";
    this.findingsPanel.setAttribute("role", "tabpanel");
    this.findingsPanel.setAttribute("aria-labelledby", "improve-tab-findings");

    this.proposalsPanel = el("div", "improve-tabpanel");
    this.proposalsPanel.id = "improve-panel-proposals";
    this.proposalsPanel.setAttribute("role", "tabpanel");
    this.proposalsPanel.setAttribute("aria-labelledby", "improve-tab-proposals");

    body.append(this.findingsPanel, this.proposalsPanel);
    this.root.append(header, tablist, body);
    this.syncTabAttributes();
  }

  private syncTabAttributes(): void {
    const isFindings = this.activeTab === "findings";
    this.findingsTabBtn.setAttribute("aria-selected", String(isFindings));
    this.findingsTabBtn.tabIndex = isFindings ? 0 : -1;
    this.findingsTabBtn.classList.toggle("active", isFindings);
    this.findingsPanel.hidden = !isFindings;

    this.proposalsTabBtn.setAttribute("aria-selected", String(!isFindings));
    this.proposalsTabBtn.tabIndex = !isFindings ? 0 : -1;
    this.proposalsTabBtn.classList.toggle("active", !isFindings);
    this.proposalsPanel.hidden = isFindings;
  }

  get opened(): boolean {
    return this.isOpen;
  }

  setTab(tab: ImproveTab): void {
    if (this.activeTab === tab) return;
    this.activeTab = tab;
    this.activeFindingId = null;
    this.activeEvidenceKey = null;
    this.callbacks.onClearHighlights();
    this.syncTabAttributes();
    this.renderFindings();
    this.renderProposals();
  }

  open(trigger?: HTMLElement | null): void {
    if (trigger) this.triggerEl = trigger;
    this.isOpen = true;
    this.root.classList.remove("hidden");
    this.syncTabAttributes();
    this.findingsTabBtn.focus();
    void this.refresh();
  }

  close(): void {
    if (!this.isOpen) return;
    this.isOpen = false;
    this.activeFindingId = null;
    this.activeEvidenceKey = null;
    this.root.classList.add("hidden");
    this.callbacks.onClearHighlights();
    this.callbacks.onClose?.();
    if (this.triggerEl && this.triggerEl.isConnected) {
      this.triggerEl.focus();
    }
  }

  toggle(trigger?: HTMLElement | null): void {
    if (this.isOpen) this.close();
    else this.open(trigger);
  }

  onContextChanged(): void {
    if (!this.isOpen) return;
    this.activeFindingId = null;
    this.activeEvidenceKey = null;
    this.callbacks.onClearHighlights();
    void this.refresh();
  }

  async refresh(): Promise<void> {
    await Promise.all([this.loadFindings(), this.loadProposals()]);
  }

  private async loadFindings(): Promise<void> {
    const reqId = ++this.analysisRequestId;
    const { sessionId } = this.callbacks.getContext();
    this.lastAnalysisError = null;
    if (!sessionId) {
      this.analysisLoading = false;
      this.lastAnalysis = null;
      this.renderFindings();
      return;
    }

    this.analysisLoading = true;
    this.renderFindings();
    try {
      const res = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/analysis`);
      if (reqId !== this.analysisRequestId) return;
      if (!res.ok) {
        this.lastAnalysis = null;
        this.lastAnalysisError = await httpErrorMessage(res, "Loading findings");
      } else {
        this.lastAnalysis = (await res.json()) as ProcessAnalysisReport;
      }
    } catch {
      if (reqId !== this.analysisRequestId) return;
      this.lastAnalysis = null;
      this.lastAnalysisError = "Couldn't reach the server to load session findings.";
    } finally {
      if (reqId === this.analysisRequestId) {
        this.analysisLoading = false;
        this.renderFindings();
      }
    }
  }

  private async loadProposals(): Promise<void> {
    const reqId = ++this.proposalsRequestId;
    const { workspaceRoot } = this.callbacks.getContext();
    this.lastProposalsError = null;
    this.proposalsUnsupported = false;
    this.proposalsLoading = true;
    this.renderProposals();

    const query = workspaceRoot
      ? `?workspaceRoot=${encodeURIComponent(workspaceRoot)}`
      : "";
    try {
      const res = await fetch(`/api/proposals${query}`);
      if (reqId !== this.proposalsRequestId) return;
      if (res.status === 404) {
        this.lastProposals = [];
        this.proposalsUnsupported = true;
      } else if (!res.ok) {
        this.lastProposals = [];
        this.lastProposalsError = await httpErrorMessage(res, "Loading proposals");
      } else {
        const body = (await res.json()) as { proposals?: ProposalRecord[] } | ProposalRecord[];
        this.lastProposals = Array.isArray(body) ? body : (body.proposals ?? []);
      }
    } catch {
      if (reqId !== this.proposalsRequestId) return;
      this.lastProposals = [];
      this.lastProposalsError = "Couldn't reach the server to load proposals.";
    } finally {
      if (reqId === this.proposalsRequestId) {
        this.proposalsLoading = false;
        this.renderProposals();
      }
    }
  }

  private renderFindings(): void {
    this.findingsPanel.replaceChildren();
    const { sessionId, workspaceRoot } = this.callbacks.getContext();

    if (!sessionId) {
      const empty = el("div", "improve-empty");
      empty.append(
        el("h3", "improve-empty-title", "No session selected"),
        el(
          "p",
          "improve-empty-text",
          "Select a trace session from the toolbar to inspect friction findings and highlight related nodes in the graph.",
        ),
      );
      this.findingsPanel.append(empty);
      return;
    }

    const actionBar = el("div", "improve-action-bar");
    const proposeBtn = el("button", "primary-btn improve-propose-btn", "Propose improvement");
    proposeBtn.type = "button";
    proposeBtn.addEventListener("click", async () => {
      const prompt = buildProposePrompt(sessionId, workspaceRoot || ".");
      const ok = await copyText(prompt);
      if (ok) {
        showToast("Improvement prompt copied. Paste it into any MCP agent.", "info");
      } else {
        showToast("Couldn't copy prompt to clipboard.", "error");
      }
    });
    actionBar.append(proposeBtn);

    if (this.activeFindingId) {
      const clearBtn = el("button", "improve-link-btn", "Clear highlight");
      clearBtn.type = "button";
      clearBtn.addEventListener("click", () => {
        this.activeFindingId = null;
        this.callbacks.onClearHighlights();
        this.renderFindings();
      });
      actionBar.append(clearBtn);
    }

    this.findingsPanel.append(actionBar);

    if (this.analysisLoading) {
      this.findingsPanel.append(el("p", "improve-state-text", "Analyzing session trace…"));
      return;
    }

    if (this.lastAnalysisError) {
      const errBox = el("div", "improve-error");
      errBox.setAttribute("role", "alert");
      errBox.textContent = this.lastAnalysisError;
      this.findingsPanel.append(errBox);
      return;
    }

    const report = this.lastAnalysis;
    if (!report) return;

    const metricsRow = el("div", "improve-metrics-row");
    const metricItems: Array<[string, string]> = [
      ["Errors", String(report.metrics.errorCount)],
      ["Retries", String(report.metrics.retryLoops)],
      ["Thrash", String(report.metrics.editThrashFiles)],
      ["Slow", String(report.metrics.slowSteps)],
    ];
    for (const [label, value] of metricItems) {
      const chip = el("div", "improve-metric-chip");
      chip.append(el("span", "improve-metric-label", label), el("strong", "improve-metric-value", value));
      metricsRow.append(chip);
    }
    this.findingsPanel.append(metricsRow);

    const findings = [...report.findings].sort(
      (a, b) => severityRank(a.severity) - severityRank(b.severity),
    );

    if (findings.length === 0) {
      const empty = el("div", "improve-empty");
      empty.append(
        el("h3", "improve-empty-title", "No friction findings yet"),
        el(
          "p",
          "improve-empty-text",
          "This trace looks clean so far. Click \"Propose improvement\" above to ask your MCP agent to review the codebase directly.",
        ),
      );
      this.findingsPanel.append(empty);
      return;
    }

    const list = el("div", "improve-list");
    for (const finding of findings) {
      const isSelected = this.activeFindingId === finding.id;
      const card = el("button", `improve-finding-card${isSelected ? " active" : ""}`);
      card.type = "button";
      card.setAttribute("aria-pressed", String(isSelected));
      card.dataset.findingId = finding.id;

      const top = el("div", "improve-card-badges");
      top.append(
        el("span", `badge severity-${finding.severity}`, finding.severity),
        el("span", "badge", finding.category.replace(/_/g, " ")),
      );

      const title = el("span", "improve-card-title", finding.title);
      const cause = el("span", "improve-card-text", finding.rootCause);

      const evCount = finding.evidence.eventIds.length;
      const metaParts = [`${evCount} ${evCount === 1 ? "event" : "events"}`];
      if (finding.evidence.paths.length > 0) {
        metaParts.push(`${finding.evidence.paths.length} ${finding.evidence.paths.length === 1 ? "file" : "files"}`);
      }
      if (finding.evidence.commands.length > 0) {
        metaParts.push(`${finding.evidence.commands.length} ${finding.evidence.commands.length === 1 ? "cmd" : "cmds"}`);
      }
      const meta = el("span", "improve-card-meta", metaParts.join(" · "));

      card.append(top, title, cause, meta);
      card.addEventListener("click", () => {
        if (this.activeFindingId === finding.id) {
          this.activeFindingId = null;
          this.callbacks.onClearHighlights();
          this.renderFindings();
          return;
        }
        this.activeFindingId = finding.id;
        const matched = this.callbacks.onHighlightEvents(finding.evidence.eventIds);
        if (matched.length === 0) {
          showToast("No matching nodes found on the current graph for this finding.", "info");
        }
        this.renderFindings();
      });

      list.append(card);
    }

    this.findingsPanel.append(list);
  }

  private renderProposals(): void {
    this.proposalsPanel.replaceChildren();

    if (this.proposalsLoading) {
      this.proposalsPanel.append(el("p", "improve-state-text", "Loading proposals…"));
      return;
    }

    if (this.lastProposalsError) {
      const errBox = el("div", "improve-error");
      errBox.setAttribute("role", "alert");
      errBox.textContent = this.lastProposalsError;
      this.proposalsPanel.append(errBox);
      return;
    }

    if (this.proposalsUnsupported) {
      const empty = el("div", "improve-empty");
      empty.append(
        el("h3", "improve-empty-title", "Proposals endpoint unavailable"),
        el(
          "p",
          "improve-empty-text",
          "This server version does not expose /api/proposals yet. Run the updated backend to review, approve, and reject agent proposals here.",
        ),
      );
      this.proposalsPanel.append(empty);
      return;
    }

    if (this.lastProposals.length === 0) {
      const empty = el("div", "improve-empty");
      empty.append(
        el("h3", "improve-empty-title", "No proposals yet"),
        el(
          "p",
          "improve-empty-text",
          "Switch to the Findings tab, click \"Propose improvement\", and paste the prompt into your MCP agent to create an evidence-backed proposal.",
        ),
      );
      this.proposalsPanel.append(empty);
      return;
    }

    const list = el("div", "improve-list");
    for (const proposal of this.lastProposals) {
      list.append(this.buildProposalCard(proposal));
    }
    this.proposalsPanel.append(list);
  }

  private buildProposalCard(proposal: ProposalRecord): HTMLElement {
    const card = el("article", "improve-proposal-card");
    card.dataset.proposalId = proposal.id;

    const top = el("div", "improve-card-badges");
    top.append(
      el("span", `badge proposal-status-${proposal.status}`, proposal.status),
      el("span", "badge proposal-effort", `Effort ${proposal.effort}`),
    );
    card.append(top, el("h3", "improve-proposal-title", proposal.title));

    const problemSection = el("div", "improve-section");
    problemSection.append(
      el("h4", "section-heading", "Problem"),
      el("p", "improve-card-text", proposal.problem),
    );
    card.append(problemSection);

    const rootSection = el("div", "improve-section");
    rootSection.append(
      el("h4", "section-heading", "Root cause"),
      el("p", "improve-card-text", proposal.rootCause),
    );
    card.append(rootSection);

    const evSection = el("div", "improve-section");
    evSection.append(el("h4", "section-heading", "Evidence"));
    const evList = el("div", "improve-evidence-list");
    proposal.evidence.forEach((ev, idx) => {
      const key = `${proposal.id}:${idx}`;
      const isSelected = this.activeEvidenceKey === key;
      const btn = el("button", `improve-evidence-btn${isSelected ? " active" : ""}`);
      btn.type = "button";
      btn.setAttribute("aria-pressed", String(isSelected));
      const count = ev.eventIds.length;
      const label = `${ev.note} (${count} ${count === 1 ? "event" : "events"})`;
      btn.textContent = label;
      btn.addEventListener("click", () => {
        if (this.activeEvidenceKey === key) {
          this.activeEvidenceKey = null;
          this.callbacks.onClearHighlights();
          this.renderProposals();
          return;
        }
        this.activeEvidenceKey = key;
        const matched = this.callbacks.onHighlightEvents(ev.eventIds);
        if (matched.length === 0) {
          showToast("Linked evidence events belong to another session or aren't visible.", "info");
        }
        this.renderProposals();
      });
      evList.append(btn);
    });
    evSection.append(evList);
    card.append(evSection);

    const changesSection = el("div", "improve-section");
    changesSection.append(el("h4", "section-heading", "Changes"));
    const changeList = el("ul", "improve-bullet-list");
    for (const change of proposal.changes) {
      const li = el("li", "improve-change-item");
      li.append(
        el("span", `badge change-action-${change.action}`, change.action),
        el("code", "improve-file-code", change.file),
        el("span", "improve-change-desc", change.description),
      );
      changeList.append(li);
    }
    changesSection.append(changeList);
    card.append(changesSection);

    const accSection = el("div", "improve-section");
    accSection.append(el("h4", "section-heading", "Acceptance criteria"));
    const accList = el("ul", "improve-bullet-list");
    for (const item of proposal.acceptance) {
      accList.append(el("li", "", item));
    }
    accSection.append(accList);
    card.append(accSection);

    if (proposal.risks.length > 0) {
      const risksSection = el("div", "improve-section");
      risksSection.append(el("h4", "section-heading", "Risks"));
      const riskList = el("ul", "improve-bullet-list");
      for (const risk of proposal.risks) {
        riskList.append(el("li", "", risk));
      }
      risksSection.append(riskList);
      card.append(risksSection);
    }

    if (proposal.metricDelta && Object.keys(proposal.metricDelta).length > 0) {
      const deltaSection = el("div", "improve-section");
      deltaSection.append(el("h4", "section-heading", "Metric delta"));
      const deltaGrid = el("div", "improve-delta-grid");
      for (const [metric, delta] of Object.entries(proposal.metricDelta)) {
        const pill = el("div", "improve-delta-pill");
        pill.append(
          el("span", "improve-delta-name", metric),
          el("strong", "improve-delta-val", formatDeltaValue(delta)),
        );
        deltaGrid.append(pill);
      }
      deltaSection.append(deltaGrid);
      if (proposal.verificationNote) {
        deltaSection.append(el("p", "improve-card-meta", proposal.verificationNote));
      }
      card.append(deltaSection);
    }

    const footer = el("div", "improve-proposal-actions");
    if (statusCanApprove(proposal.status)) {
      const approveBtn = el("button", "primary-btn", "Approve");
      approveBtn.type = "button";
      approveBtn.addEventListener("click", () => this.confirmTransition(proposal, "approved"));
      footer.append(approveBtn);
    }

    if (statusCanReject(proposal.status)) {
      const rejectBtn = el("button", "danger-btn", "Reject");
      rejectBtn.type = "button";
      rejectBtn.addEventListener("click", () => this.confirmTransition(proposal, "rejected"));
      footer.append(rejectBtn);
    }

    if (proposal.status === "approved") {
      const copyBtn = el("button", "confirm-cancel-btn", "Copy implementation prompt");
      copyBtn.type = "button";
      copyBtn.addEventListener("click", async () => {
        const ok = await copyText(buildImplementationPrompt(proposal));
        if (ok) {
          showToast("Implementation prompt copied.", "info");
        } else {
          showToast("Couldn't copy prompt to clipboard.", "error");
        }
      });
      footer.append(copyBtn);
    }

    if (footer.childElementCount > 0) {
      card.append(footer);
    }

    return card;
  }

  private confirmTransition(proposal: ProposalRecord, nextStatus: "approved" | "rejected"): void {
    const isApprove = nextStatus === "approved";
    void confirmDestructiveAction({
      title: isApprove ? "Approve this proposal?" : "Reject this proposal?",
      description: isApprove
        ? `Mark "${proposal.title}" as approved so an agent can implement its planned changes.`
        : `Reject "${proposal.title}". Rejected proposals remain visible for history and cannot be re-opened.`,
      detail: `${proposal.id} · ${proposal.changes.length} ${proposal.changes.length === 1 ? "file" : "files"} · Effort ${proposal.effort}`,
      confirmLabel: isApprove ? "Approve proposal" : "Reject proposal",
      busyLabel: isApprove ? "Approving…" : "Rejecting…",
      onConfirm: async () => {
        let res: Response;
        try {
          res = await fetch(`/api/proposals/${encodeURIComponent(proposal.id)}`, {
            method: "PATCH",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ status: nextStatus }),
          });
        } catch {
          throw new Error("Couldn't reach the server to update the proposal.");
        }
        if (!res.ok) {
          throw new Error(await httpErrorMessage(res, isApprove ? "Approving proposal" : "Rejecting proposal"));
        }
        showToast(
          isApprove ? `Approved "${proposal.title}".` : `Rejected "${proposal.title}".`,
          "info",
        );
        await this.loadProposals();
      },
    });
  }
}
