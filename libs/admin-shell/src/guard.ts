import { AsyncLocalStorage } from 'node:async_hooks';
import { promiseHooks } from 'node:v8';

export type BackgroundErrorReport = (error: unknown) => void;

export type Guard = <T>(run: () => Promise<T>) => Promise<T>;

const scope = new AsyncLocalStorage<BackgroundErrorReport>();
const reporters = new WeakMap<Promise<unknown>, BackgroundErrorReport>();
let filterInstalled = false;
let running = 0;
let stopHook: (() => void) | null = null;

function installFilter(): void {
  if (filterInstalled) {
    return;
  }
  const emit = process.emit;
  process.emit = function filtered(this: NodeJS.Process, event: string | symbol, ...args: unknown[]): boolean {
    const report = event === 'unhandledRejection' ? reporters.get(args[1] as Promise<unknown>) : undefined;
    if (report) {
      report(args[0]);
      return true;
    }
    return Reflect.apply(emit, this, [event, ...args]) as boolean;
  } as NodeJS.Process['emit'];
  filterInstalled = true;
}

function tagPromisesBornInScripts(): void {
  const stop = promiseHooks.onInit((promise: Promise<unknown>) => {
    const report = scope.getStore();
    if (report) {
      reporters.set(promise, report);
    }
  });
  stopHook = () => Reflect.apply(stop, undefined, []);
}

/**
 * Promises born while a script runs (its own and every async continuation of it) are tagged; when one
 * rejects with nobody listening, it is reported instead of reaching the process's `unhandledRejection`
 * handlers, which in a typical app shut it down. A rejection born outside a script is left alone.
 * The promise hook is only on while a script runs: it costs nothing the rest of the time.
 */
export function createGuard(report: BackgroundErrorReport): Guard {
  installFilter();
  return async (run) => {
    if (running === 0) {
      tagPromisesBornInScripts();
    }
    running += 1;
    try {
      return await scope.run(report, run);
    } finally {
      running -= 1;
      if (running === 0) {
        stopHook?.();
        stopHook = null;
      }
    }
  };
}
