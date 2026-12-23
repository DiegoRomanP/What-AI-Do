import type { DiffHunk, DiffLine, FileEditPayload } from "../../src/graph/types";

export type DiffViewMode = "unified" | "split";

const CHANGE_LABEL: Record<FileEditPayload["changeType"], string> = {
  create: "nuevo",
  modify: "modificado",
  delete: "eliminado",
  rename: "renombrado",
};

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function renderUnifiedTable(hunks: DiffHunk[]): string {
  const rows: string[] = [];
  for (const hunk of hunks) {
    rows.push(`<tr class="diff-hunk-row"><td colspan="4">${escapeHtml(hunk.header)}</td></tr>`);
    for (const line of hunk.lines) {
      const cls =
        line.kind === "add" ? "diff-add" : line.kind === "del" ? "diff-del" : "diff-context";
      const sign = line.kind === "add" ? "+" : line.kind === "del" ? "−" : " ";
      rows.push(
        `<tr class="${cls}">` +
          `<td class="diff-ln">${line.oldLine ?? ""}</td>` +
          `<td class="diff-ln">${line.newLine ?? ""}</td>` +
          `<td class="diff-sign">${sign}</td>` +
          `<td class="diff-code">${escapeHtml(line.text)}</td>` +
          `</tr>`,
      );
    }
  }
  return `<div class="diff-table-wrap"><table class="diff-table"><tbody>${rows.join("")}</tbody></table></div>`;
}

function renderSplitTable(hunks: DiffHunk[]): string {
  const rows: string[] = [];
  for (const hunk of hunks) {
    rows.push(`<tr class="diff-hunk-row"><td colspan="4">${escapeHtml(hunk.header)}</td></tr>`);
    let i = 0;
    const lines = hunk.lines;
    while (i < lines.length) {
      const current = lines[i];
      if (current.kind === "context") {
        rows.push(
          `<tr class="diff-context">` +
            `<td class="diff-ln">${current.oldLine ?? ""}</td>` +
            `<td class="diff-code">${escapeHtml(current.text)}</td>` +
            `<td class="diff-ln">${current.newLine ?? ""}</td>` +
            `<td class="diff-code">${escapeHtml(current.text)}</td>` +
            `</tr>`,
        );
        i++;
        continue;
      }

      // Pair contiguous deletions with following additions side-by-side
      const dels: DiffLine[] = [];
      const adds: DiffLine[] = [];
      while (i < lines.length && lines[i].kind === "del") {
        dels.push(lines[i++]);
      }
      while (i < lines.length && lines[i].kind === "add") {
        adds.push(lines[i++]);
      }
      const pairCount = Math.max(dels.length, adds.length);
      for (let p = 0; p < pairCount; p++) {
        const left = dels[p];
        const right = adds[p];
        rows.push(
          `<tr>` +
            `<td class="diff-ln ${left ? "diff-cell-del" : "diff-cell-empty"}">${left?.oldLine ?? ""}</td>` +
            `<td class="diff-code ${left ? "diff-cell-del" : "diff-cell-empty"}">${left ? escapeHtml(`− ${left.text}`) : ""}</td>` +
            `<td class="diff-ln ${right ? "diff-cell-add" : "diff-cell-empty"}">${right?.newLine ?? ""}</td>` +
            `<td class="diff-code ${right ? "diff-cell-add" : "diff-cell-empty"}">${right ? escapeHtml(`+ ${right.text}`) : ""}</td>` +
            `</tr>`,
        );
      }
    }
  }
  return `<div class="diff-table-wrap"><table class="diff-table diff-split-table"><tbody>${rows.join("")}</tbody></table></div>`;
}

export function renderDiffView(
  container: HTMLElement,
  payload: FileEditPayload,
  mode: DiffViewMode,
  onModeChange: (nextMode: DiffViewMode) => void,
): void {
  const notices: string[] = [];
  if (payload.skippedReason === "sensitive") {
    notices.push("Archivo sensible: el contenido del diff se omite por seguridad.");
  } else if (payload.skippedReason === "binary") {
    notices.push("Archivo binario: sin diff por líneas.");
  } else if (payload.skippedReason === "too_large") {
    notices.push("El archivo supera el límite de captura de 512 KB: sin diff.");
  } else if (payload.redacted) {
    notices.push("Los patrones con forma de secreto se ocultaron como [REDACTED].");
  }

  const noticeHtml = notices
    .map((msg) => `<div class="diff-notice">${escapeHtml(msg)}</div>`)
    .join("");

  const toolbarHtml =
    `<div class="diff-toolbar">` +
    `<div class="diff-summary">` +
    `<span class="badge type-file_edit">${escapeHtml(CHANGE_LABEL[payload.changeType] ?? payload.changeType)}</span>` +
    `<span class="stat-add">+${payload.additions}</span>` +
    `<span class="stat-del">−${payload.deletions}</span>` +
    `</div>` +
    `<div class="diff-mode-toggle">` +
    `<button type="button" class="diff-mode-btn ${mode === "unified" ? "active" : ""}" data-diff-mode="unified">Unificado</button>` +
    `<button type="button" class="diff-mode-btn ${mode === "split" ? "active" : ""}" data-diff-mode="split">Dividido</button>` +
    `</div>` +
    `</div>`;

  const bodyHtml =
    payload.diffHunks.length === 0
      ? `<div class="detail-card"><p class="thought-prose">No se capturaron bloques de diff para esta edición.</p></div>`
      : mode === "split"
        ? renderSplitTable(payload.diffHunks)
        : renderUnifiedTable(payload.diffHunks);

  container.innerHTML = `${toolbarHtml}${noticeHtml}${bodyHtml}`;

  container.querySelectorAll<HTMLButtonElement>("[data-diff-mode]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const next = btn.dataset.diffMode === "split" ? "split" : "unified";
      if (next !== mode) onModeChange(next);
    });
  });
}
