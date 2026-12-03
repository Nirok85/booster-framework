export type CdpEventHandler = (params: Record<string, unknown>) => void;

type ConnectState = 'idle' | 'connecting' | 'open' | 'closed';

export class CdpClient {
  private ws: WebSocket | null = null;
  private nextId = 1;
  private closed = false;
  private connectState: ConnectState = 'idle';
  private readonly pending = new Map<
    number,
    { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }
  >();
  private readonly listeners = new Map<string, Set<CdpEventHandler>>();
  private readonly closeListeners = new Set<() => void>();

  constructor(private readonly wsUrl: string) {}

  async connect(timeoutMs: number = 5000): Promise<void> {
    if (this.connectState === 'open' && this.ws && !this.closed) return;
    if (this.connectState !== 'idle') {
      throw new Error(`CDP cannot connect from state '${this.connectState}'`);
    }
    this.connectState = 'connecting';
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(this.wsUrl);
      let settled = false;
      const failConnect = (err: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (this.connectState !== 'closed') {
          this.connectState = 'closed';
          this.closed = true;
        }
        this.ws = null;
        try { ws.close(); } catch { /* ignore */ }
        reject(err);
      };

      const timer = setTimeout(() => {
        failConnect(new Error(`CDP connect timeout: ${this.wsUrl}`));
      }, timeoutMs);

      ws.addEventListener('open', () => {
        if (settled || this.connectState !== 'connecting' || this.closed) {
          try { ws.close(); } catch { /* ignore */ }
          return;
        }
        settled = true;
        clearTimeout(timer);
        this.connectState = 'open';
        this.ws = ws;
        resolve();
      });
      ws.addEventListener('error', () => {
        if (!settled) {
          failConnect(new Error(`CDP connect failed: ${this.wsUrl}`));
        } else {
          this.handleDisconnect();
        }
      });
      ws.addEventListener('message', (ev) => {
        if (this.connectState !== 'open') return;
        this.handleRawMessage(String(ev.data));
      });
      ws.addEventListener('close', () => {
        clearTimeout(timer);
        if (!settled) {
          failConnect(new Error(`CDP socket closed during connect: ${this.wsUrl}`));
        } else {
          this.handleDisconnect();
        }
      });
    });
  }

  private handleRawMessage(raw: string): void {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return;
    }
    if (typeof msg['id'] === 'number') {
      const entry = this.pending.get(msg['id']);
      if (!entry) return;
      this.pending.delete(msg['id']);
      clearTimeout(entry.timer);
      const errObj = msg['error'] as { message?: string } | undefined;
      if (errObj) {
        entry.reject(new Error(errObj.message ?? 'CDP error'));
      } else {
        entry.resolve(msg['result'] ?? {});
      }
      return;
    }
    if (typeof msg['method'] === 'string') {
      const handlers = this.listeners.get(msg['method']);
      if (!handlers) return;
      const params = (msg['params'] && typeof msg['params'] === 'object')
        ? (msg['params'] as Record<string, unknown>)
        : {};
      for (const cb of handlers) {
        try { cb(params); } catch { /* isolate handler errors */ }
      }
    }
  }

  private handleDisconnect(): void {
    this.ws = null;
    this.connectState = 'closed';
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error('CDP connection closed'));
      this.pending.delete(id);
    }
    if (!this.closed) {
      this.closed = true;
      for (const cb of this.closeListeners) {
        try { cb(); } catch { /* ignore */ }
      }
    }
  }

  isOpen(): boolean {
    return this.connectState === 'open' && this.ws !== null && !this.closed;
  }

  on(method: string, cb: CdpEventHandler): () => void {
    let set = this.listeners.get(method);
    if (!set) {
      set = new Set();
      this.listeners.set(method, set);
    }
    set.add(cb);
    return () => {
      set?.delete(cb);
      if (set?.size === 0) this.listeners.delete(method);
    };
  }

  onClose(cb: () => void): () => void {
    this.closeListeners.add(cb);
    return () => this.closeListeners.delete(cb);
  }

  call<T = Record<string, unknown>>(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs: number = 10000,
  ): Promise<T> {
    if (!this.ws || this.closed) {
      return Promise.reject(new Error(`CDP not connected (${method})`));
    }
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`CDP call timeout (${method}) after ${timeoutMs}ms`));
        }
      }, timeoutMs);
      this.pending.set(id, {
        resolve: resolve as (v: unknown) => void,
        reject,
        timer,
      });
      try {
        this.ws!.send(JSON.stringify({ id, method, params }));
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  async evaluate<T = unknown>(
    expression: string,
    opts?: { awaitPromise?: boolean; returnByValue?: boolean; timeoutMs?: number; contextId?: number },
  ): Promise<T> {
    const res = await this.call<{
      result?: { value?: T; description?: string };
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    }>(
      'Runtime.evaluate',
      {
        expression,
        awaitPromise: opts?.awaitPromise ?? false,
        returnByValue: opts?.returnByValue ?? true,
        ...(opts?.contextId !== undefined ? { contextId: opts.contextId } : {}),
      },
      opts?.timeoutMs ?? 15000,
    );
    if (res.exceptionDetails) {
      const detail = res.exceptionDetails.exception?.description
        || res.exceptionDetails.text
        || 'Runtime.evaluate exception';
      throw new Error(detail);
    }
    return res.result?.value as T;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.connectState = 'closed';
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error('CDP client closed'));
      this.pending.delete(id);
    }
    try { this.ws?.close(); } catch { /* ignore */ }
    this.ws = null;
    for (const cb of this.closeListeners) {
      try { cb(); } catch { /* ignore */ }
    }
  }
}
