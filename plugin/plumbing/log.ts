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

// Ring + subscriber sink: registered at module load
addSink((entry) => {
  if (ring.length < RING_SIZE) {
    ring.push(entry);
  } else {
    ring[ringHead] = entry;
    ringHead = (ringHead + 1) % RING_SIZE;
  }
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

export function hydrateLog(entries: LogEntry[]): void {
  if (entries.length === 0) return;
  const combined = [...entries, ...getRecentLog()];
  const kept = combined.length > RING_SIZE ? combined.slice(combined.length - RING_SIZE) : combined;
  ring.length = 0;
  ring.push(...kept);
  ringHead = 0;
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
  now?: () => number;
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

function parseLogJsonl(raw: ArrayBuffer | Uint8Array | null): LogEntry[] {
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
  private inFlight = false;
  private flushQueued = false;
  private disposed = false;
  private started = false;
  private unsub: (() => void) | null = null;

  constructor(private io: LogPersistenceIO) {}

  private now(): number {
    return this.io.now ? this.io.now() : Date.now();
  }

  async start(): Promise<void> {
    let raw: ArrayBuffer | Uint8Array | null = null;
    try {
      raw = await this.io.read();
    } catch {
      raw = null;
    }
    if (this.disposed) return;

    const restored = pruneEntries(parseLogJsonl(raw), this.now());
    if (restored.length > 0) hydrateLog(restored);
    this.started = true;
    this.unsub = subscribeLog((entry) => this.onEntry(entry));

    if (restored.length > 0) {
      log.info("--- restarted ---", this.io.version ? { version: this.io.version } : undefined);
      this.cancelTimer();
      await this.flush();
      return;
    }
    const early = pruneEntries(getRecentLog(), this.now());
    if (early.some((e) => e.level === "warn" || e.level === "error")) {
      await this.flush();
    } else if (early.length > 0) {
      this.schedule();
    }
  }

  private onEntry(entry: LogEntry): void {
    if (this.disposed) return;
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

  async flush(): Promise<void> {
    if (this.inFlight) {
      this.flushQueued = true;
      return;
    }
    this.inFlight = true;
    try {
      const lines = pruneEntries(getRecentLog(), this.now())
        .map((e) => JSON.stringify(e))
        .join("\n");
      await this.io.write(new TextEncoder().encode(lines));
    } catch {
      // silent: never emit logs from persistence failures
    } finally {
      this.inFlight = false;
      if (this.flushQueued) {
        this.flushQueued = false;
        void this.flush();
      }
    }
  }

  flushPending(): void {
    if (!this.started || this.timer === null) return;
    this.cancelTimer();
    void this.flush();
  }

  clear(): void {
    this.cancelTimer();
    this.flushQueued = false;
  }

  stop(): void {
    this.disposed = true;
    this.unsub?.();
    this.unsub = null;
    this.flushPending();
  }
}

let activePersister: LogPersister | null = null;

export function startLogPersistence(io: LogPersistenceIO): Promise<void> {
  activePersister?.stop();
  activePersister = new LogPersister(io);
  return activePersister.start();
}

export function flushLogPersistence(): void {
  activePersister?.flushPending();
}

export function stopLogPersistence(): void {
  activePersister?.stop();
  activePersister = null;
}
