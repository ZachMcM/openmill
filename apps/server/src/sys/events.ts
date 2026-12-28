export interface EventBus {
  emit(): void;
  subscribe(listener: () => void): () => void;
}

export function createEventBus(log: (message: string) => void = () => {}): EventBus {
  const listeners = new Set<() => void>();

  return {
    emit() {
      for (const listener of listeners) {
        try {
          listener();
        } catch (error) {
          log(`event listener failed: ${String(error)}`);
        }
      }
    },
    subscribe(listener) {
      listeners.add(listener);

      return () => listeners.delete(listener);
    },
  };
}
