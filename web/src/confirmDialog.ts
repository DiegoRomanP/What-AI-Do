export type ToastVariant = "info" | "error";

export interface ConfirmDestructiveActionOptions {
  title: string;
  description: string;
  detail?: string;
  confirmLabel: string;
  busyLabel: string;
  onConfirm: () => Promise<void> | void;
}

export function trashIconSvg(): string {
  return (
    `<svg class="icon-svg" viewBox="0 0 24 24" aria-hidden="true" focusable="false">` +
    `<path d="M4 7h16" />` +
    `<path d="M9 7V5a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2" />` +
    `<path d="M6 7l1 12a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1l1-12" />` +
    `<path d="M10 11v5" />` +
    `<path d="M14 11v5" />` +
    `</svg>`
  );
}

let toastRegion: HTMLElement | null = null;

function ensureToastRegion(): HTMLElement {
  if (toastRegion?.isConnected) return toastRegion;
  const region = document.createElement("div");
  region.className = "toast-region";
  region.setAttribute("role", "status");
  region.setAttribute("aria-live", "polite");
  document.body.appendChild(region);
  toastRegion = region;
  return region;
}

export function showToast(message: string, variant: ToastVariant = "info"): void {
  const region = ensureToastRegion();
  const toast = document.createElement("div");
  toast.className = `toast toast-${variant}`;
  toast.textContent = message;
  region.appendChild(toast);

  const ttl = variant === "error" ? 6500 : 3500;
  window.setTimeout(() => {
    toast.classList.add("toast-leaving");
    window.setTimeout(() => toast.remove(), 180);
  }, ttl);
}

export async function httpErrorMessage(res: Response, action: string): Promise<string> {
  let detail = "";
  try {
    const body = (await res.json()) as { error?: unknown };
    if (typeof body.error === "string" && body.error.trim()) {
      detail = `: ${body.error.trim()}`;
    }
  } catch {
    // Non-JSON error bodies still surface the status code below.
  }
  return `${action} falló (HTTP ${res.status}${detail})`;
}

let dialogSequence = 0;

export function confirmDestructiveAction(
  options: ConfirmDestructiveActionOptions,
): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const trigger = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const restoreFocus = (): void => {
      if (trigger && trigger.isConnected) trigger.focus();
    };
    const template = document.createElement("template");
    template.innerHTML = `
      <dialog class="confirm-dialog">
        <div class="confirm-dialog-form">
          <h2 class="confirm-dialog-title"></h2>
          <p class="confirm-dialog-desc"></p>
          <p class="confirm-dialog-detail" hidden></p>
          <p class="confirm-dialog-error" role="alert" hidden></p>
          <div class="confirm-dialog-actions">
            <button type="button" class="confirm-cancel-btn" data-action="cancel">Cancelar</button>
            <button type="button" class="danger-btn confirm-submit-btn" data-action="confirm"></button>
          </div>
        </div>
      </dialog>`;

    const dialog = template.content.firstElementChild as HTMLDialogElement;
    const titleEl = dialog.querySelector<HTMLElement>(".confirm-dialog-title")!;
    const descEl = dialog.querySelector<HTMLElement>(".confirm-dialog-desc")!;
    const detailEl = dialog.querySelector<HTMLElement>(".confirm-dialog-detail")!;
    const errorEl = dialog.querySelector<HTMLElement>(".confirm-dialog-error")!;
    const cancelBtn = dialog.querySelector<HTMLButtonElement>("[data-action='cancel']")!;
    const confirmBtn = dialog.querySelector<HTMLButtonElement>("[data-action='confirm']")!;

    const idSuffix = String(++dialogSequence);
    titleEl.id = `confirm-dialog-title-${idSuffix}`;
    descEl.id = `confirm-dialog-desc-${idSuffix}`;
    detailEl.id = `confirm-dialog-detail-${idSuffix}`;
    errorEl.id = `confirm-dialog-error-${idSuffix}`;
    dialog.setAttribute("aria-labelledby", titleEl.id);

    titleEl.textContent = options.title;
    descEl.textContent = options.description;
    if (options.detail) {
      detailEl.textContent = options.detail;
      detailEl.hidden = false;
    }
    dialog.setAttribute(
      "aria-describedby",
      detailEl.hidden ? descEl.id : `${descEl.id} ${detailEl.id}`,
    );
    confirmBtn.textContent = options.confirmLabel;

    let settled = false;
    let busy = false;

    const finish = (result: boolean): void => {
      if (settled) return;
      settled = true;
      if (dialog.open) dialog.close();
      dialog.remove();
      restoreFocus();
      resolve(result);
    };

    dialog.addEventListener("cancel", (ev) => {
      if (busy) {
        ev.preventDefault();
        return;
      }
      // The native close event resolves the promise as a cancellation.
    });
    dialog.addEventListener("close", () => finish(false));
    cancelBtn.addEventListener("click", () => {
      if (!busy) finish(false);
    });

    confirmBtn.addEventListener("click", () => {
      if (busy) return;
      busy = true;
      errorEl.hidden = true;
      errorEl.textContent = "";
      confirmBtn.disabled = true;
      cancelBtn.disabled = true;
      confirmBtn.textContent = options.busyLabel;
      confirmBtn.setAttribute("aria-busy", "true");
      dialog.setAttribute("aria-busy", "true");

      void Promise.resolve()
        .then(() => options.onConfirm())
        .then(() => {
          settled = true;
          if (dialog.open) dialog.close();
          dialog.remove();
          restoreFocus();
          resolve(true);
        })
        .catch((err: unknown) => {
          const message =
            err instanceof Error && err.message
              ? err.message
              : "No se pudo completar la acción. Inténtalo de nuevo.";
          errorEl.textContent = message;
          errorEl.hidden = false;
          dialog.setAttribute(
            "aria-describedby",
            detailEl.hidden
              ? `${descEl.id} ${errorEl.id}`
              : `${descEl.id} ${detailEl.id} ${errorEl.id}`,
          );
          showToast(message, "error");
          busy = false;
          confirmBtn.disabled = false;
          cancelBtn.disabled = false;
          confirmBtn.textContent = options.confirmLabel;
          confirmBtn.removeAttribute("aria-busy");
          dialog.removeAttribute("aria-busy");
        });
    });

    document.body.appendChild(dialog);
    dialog.showModal();
    cancelBtn.focus();
  });
}
