// deno-lint-ignore-file no-console
import { addSink, emit, type LogEntry, setDebugEnabled } from "../../core/log.ts";
import { windowGlobal } from "./window.ts";

export type { Level, LogEntry } from "../../core/log.ts";

export const LOG_RETENTION_MS = 10 * 60 * 1000;
export const RECENT_LOG_FILE = "recent-log.jsonl";
const RING_SIZE = 2000;
const BATCH_MS = 2000;
const LEVELS = new Set(["debug", "info", "warn", "error"]);
const ring: LogEntry[] = [];
let ringHead = 0;
let consoleEnabled = false;
const listeners = new Set<(entry: LogEntry) => void>();

function pushRing(entry: LogEntry): void {
  if (ring.length < RING_SIZE) {
    ring.push(entry);
  } else {
    ring[ringHead] = entry;
    ringHead = (ringHead + 1) % RING_SIZE;
  }
}

// Ring + subscriber sink: registered at module load
addSink((entry) => {
  pushRing(entry);
  for (const l of listeners) {
    try {
      l(entry);
    } catch {
      // swallow listener errors
    }
  }
});

// Console sink for DevTools visibility: gated on debugLogging. `info` goes to
// console.debug, not console.info: the default console stays for errors only.
addSink((entry) => {
  if (!consoleEnabled) return;
  const fields = Object.keys(entry.fields).length > 0 ? ` ${JSON.stringify(entry.fields)}` : "";
  const line = `[geode] [${entry.level}] ${entry.msg}${fields}`;
  switch (entry.level) {
    case "debug":
    case "info":
      console.debug(line);
      break;
    case "warn":
      console.warn(line);
      break;
    case "error":
      console.error(line);
      break;
  }
});

export const log = {
  debug(msg: string, fields?: Record<string, unknown>): void {
    emit("debug", msg, fields);
  },
  info(msg: string, fields?: Record<string, unknown>): void {
    emit("info", msg, fields);
  },
  warn(msg: string, fields?: Record<string, unknown>): void {
    emit("warn", msg, fields);
  },
  error(msg: string, fields?: Record<string, unknown>): void {
    emit("error", msg, fields);
  },
};

export function setDebugLogging(enabled: boolean): void {
  setDebugEnabled(enabled);
  consoleEnabled = enabled;
}

export function getRecentLog(): LogEntry[] {
  if (ring.length < RING_SIZE) return [...ring];
  return [...ring.slice(ringHead), ...ring.slice(0, ringHead)];
}

export function clearLog(): void {
  activePersister?.clear();
  ring.length = 0;
  ringHead = 0;
}

export function subscribeLog(fn: (entry: LogEntry) => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function formatError(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

export interface LogPersistenceIO {
  read: () => Promise<ArrayBuffer | Uint8Array | null>;
  write: (bytes: Uint8Array) => Promise<void>;
  version?: string;
}

function isLogEntry(raw: unknown): raw is LogEntry {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return false;
  const e = raw as Record<string, unknown>;
  return typeof e.ts === "number" && Number.isFinite(e.ts) &&
    typeof e.level === "string" && LEVELS.has(e.level) &&
    typeof e.msg === "string" &&
    typeof e.fields === "object" && e.fields !== null && !Array.isArray(e.fields);
}

export function parseLogJsonl(raw: ArrayBuffer | Uint8Array | null): LogEntry[] {
  if (!raw) return [];
  const text = new TextDecoder().decode(raw);
  const out: LogEntry[] = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (isLogEntry(parsed)) out.push(parsed);
    } catch {
      // skip torn or malformed line
    }
  }
  return out;
}

function pruneEntries(entries: readonly LogEntry[], now: number): LogEntry[] {
  const cutoff = now - LOG_RETENTION_MS;
  const fresh = entries.filter((e) => e.ts >= cutoff);
  return fresh.length > RING_SIZE ? fresh.slice(fresh.length - RING_SIZE) : fresh;
}

class LogPersister {
  private timer: number | null = null;
  private inFlight: Promise<void> | null = null;
  private flushQueued = false;
  private disposed = false;
  private unsub: (() => void) | null = null;

  constructor(private io: LogPersistenceIO) {}

  async start(): Promise<void> {
    let raw: ArrayBuffer | Uint8Array | null = null;
    try {
      raw = await this.io.read();
    } catch {
      raw = null;
    }
    if (this.disposed) return;

    const restored = pruneEntries(parseLogJsonl(raw), Date.now());
    if (restored.length > 0) {
      const early = getRecentLog();
      ring.length = 0;
      ringHead = 0;
      ring.push(...restored);
      log.info("--- restarted ---", this.io.version ? { version: this.io.version } : undefined);
      for (const e of early) pushRing(e);
      this.unsub = subscribeLog((entry) => this.onEntry(entry));
      await this.flush();
      return;
    }
    this.unsub = subscribeLog((entry) => this.onEntry(entry));
    if (getRecentLog().length > 0) await this.flush();
  }

  private onEntry(entry: LogEntry): void {
    if (entry.level === "warn" || entry.level === "error") {
      this.cancelTimer();
      void this.flush();
      return;
    }
    this.schedule();
  }

  private schedule(): void {
    if (this.timer !== null) return;
    this.timer = windowGlobal.setTimeout(() => {
      this.timer = null;
      void this.flush();
    }, BATCH_MS);
  }

  private cancelTimer(): void {
    if (this.timer !== null) {
      windowGlobal.clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private flush(): Promise<void> {
    if (this.inFlight) {
      this.flushQueued = true;
      return this.inFlight;
    }
    this.inFlight = this.doFlush().finally(() => {
      this.inFlight = null;
      if (this.flushQueued) {
        this.flushQueued = false;
        void this.flush();
      }
    });
    return this.inFlight;
  }

  private async doFlush(): Promise<void> {
    this.cancelTimer();
    try {
      const lines: string[] = [];
      for (const entry of pruneEntries(getRecentLog(), Date.now())) {
        try {
          lines.push(JSON.stringify(entry));
        } catch {
          // skip unserializable entry so it cannot block the other lines
        }
      }
      await this.io.write(new TextEncoder().encode(lines.join("\n")));
    } catch {
      // silent: never emit logs from persistence failures
    }
  }

  flushPending(): void {
    if (this.timer === null) return;
    this.cancelTimer();
    void this.flush();
  }

  clear(): void {
    this.cancelTimer();
    this.flushQueued = false;
  }

  async stop(): Promise<void> {
    this.disposed = true;
    this.unsub?.();
    this.unsub = null;
    this.flushPending();
    while (this.inFlight) {
      await this.inFlight;
    }
  }
}

let activePersister: LogPersister | null = null;

export function startLogPersistence(io: LogPersistenceIO): Promise<void> {
  void activePersister?.stop();
  activePersister = new LogPersister(io);
  return activePersister.start();
}

export function flushLogPersistence(): void {
  activePersister?.flushPending();
}

export function stopLogPersistence(): Promise<void> {
  const prev = activePersister;
  activePersister = null;
  return prev ? prev.stop() : Promise.resolve();
}
