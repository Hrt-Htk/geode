import { formatError, log } from "../plugin/plumbing/log.ts";

export interface WatcherOptions {
  twinDir: string;
  scan: () => Promise<void> | void;
  windowMs?: number;
  onError?: (error: unknown) => void;
}

export interface Watcher {
  stop(): Promise<void>;
}

export function createWatcher(opts: WatcherOptions): Watcher {
  const windowMs = opts.windowMs ?? 2_000;
  const fsWatcher = Deno.watchFs(opts.twinDir, { recursive: true });
  let timer: number | null = null;
  let inFlight: Promise<void> | null = null;
  let pendingRerun = false;
  let stopped = false;

  const startScan = (): void => {
    inFlight = (async () => {
      try {
        await opts.scan();
      } catch (error) {
        log.error("watcher scan failed", { error: formatError(error) });
      } finally {
        inFlight = null;
        if (!stopped && pendingRerun) {
          pendingRerun = false;
          startScan();
        }
      }
    })();
  };

  const schedule = (): void => {
    if (stopped || timer !== null || pendingRerun) return;
    timer = setTimeout(() => {
      timer = null;
      if (stopped) return;
      if (inFlight) {
        pendingRerun = true;
        return;
      }
      startScan();
    }, windowMs);
  };

  const loop = (async () => {
    try {
      for await (const _event of fsWatcher) {
        schedule();
      }
      if (!stopped) {
        const err = new Error("watcher stream ended");
        log.error("watcher failed", { error: formatError(err) });
        opts.onError?.(err);
      }
    } catch (error) {
      if (!stopped) {
        log.error("watcher failed", { error: formatError(error) });
        opts.onError?.(error);
      }
    }
  })();

  return {
    async stop(): Promise<void> {
      if (stopped) {
        await loop;
        await inFlight;
        return;
      }
      stopped = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      pendingRerun = false;
      fsWatcher.close();
      await loop;
      await inFlight;
    },
  };
}
