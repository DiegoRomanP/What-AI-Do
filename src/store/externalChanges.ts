export interface ExternalChangeWatcherOptions {
  getVersion: () => number;
  onChange: () => void;
  intervalMs?: number;
}

export class ExternalChangeWatcher {
  private readonly getVersion: () => number;
  private readonly onChange: () => void;
  private readonly intervalMs: number;
  private timer: ReturnType<typeof setInterval> | null = null;
  private clients = 0;
  private lastVersion = 0;

  constructor(options: ExternalChangeWatcherOptions) {
    this.getVersion = options.getVersion;
    this.onChange = options.onChange;
    this.intervalMs = options.intervalMs ?? 500;
  }

  attach(): () => void {
    this.clients += 1;
    if (this.clients === 1) {
      this.start();
    }
    let detached = false;
    return () => {
      if (detached) return;
      detached = true;
      this.clients = Math.max(0, this.clients - 1);
      if (this.clients === 0) {
        this.stop();
      }
    };
  }

  isRunning(): boolean {
    return this.timer !== null;
  }

  clientCount(): number {
    return this.clients;
  }

  private start(): void {
    try {
      this.lastVersion = this.getVersion();
    } catch {
      this.lastVersion = 0;
    }
    this.timer = setInterval(() => {
      try {
        const next = this.getVersion();
        if (next !== this.lastVersion) {
          this.lastVersion = next;
          this.onChange();
        }
      } catch {
      }
    }, this.intervalMs);
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}
