export interface BusMessage {
  kind:
    | "session_created"
    | "session_updated"
    | "session_deleted"
    | "event_deleted"
    | "event";
  sessionId: string;
  data: unknown;
}

type Listener = (message: BusMessage) => void;

export class TraceBus {
  private sessionListeners = new Map<string, Set<Listener>>();
  private globalListeners = new Set<Listener>();

  subscribe(sessionId: string, listener: Listener): () => void {
    let set = this.sessionListeners.get(sessionId);
    if (!set) {
      set = new Set();
      this.sessionListeners.set(sessionId, set);
    }
    set.add(listener);
    return () => {
      const existing = this.sessionListeners.get(sessionId);
      if (!existing) return;
      existing.delete(listener);
      if (existing.size === 0) {
        this.sessionListeners.delete(sessionId);
      }
    };
  }

  subscribeAll(listener: Listener): () => void {
    this.globalListeners.add(listener);
    return () => {
      this.globalListeners.delete(listener);
    };
  }

  publish(message: BusMessage): void {
    const targeted = this.sessionListeners.get(message.sessionId);
    if (targeted) {
      for (const listener of [...targeted]) {
        try {
          listener(message);
        } catch {
          // Never let a disconnected/broken subscriber crash event ingestion
        }
      }
    }
    for (const listener of [...this.globalListeners]) {
      try {
        listener(message);
      } catch {
        // Ignore subscriber error
      }
    }
  }
}
