import { createRequire } from 'node:module';
import * as path from 'node:path';

import { BackgroundErrorReport, createGuard, Guard } from './guard';

/** The global the relay's scripts look for: the only thing a process adds to take part. */
export const SHELL_GLOBAL = '__adminShell';

export type ShellEvent = { tool: string; source: string };

export type ShellNamedInstance = { name: string; instance: unknown };

/** What a script sees in the process: named singletons, a require rooted at the app, and optional read-only SQL. */
export type ShellHandle = {
  get(name: string): unknown;
  list(): string[];
  require: NodeJS.Require;
  audit(event: ShellEvent): void;
  query?(sql: string, params?: unknown[]): Promise<unknown[]>;
  /** Runs a script so that a promise it leaves rejecting in the background is reported, never fatal. */
  guard: Guard;
};

export type ShellOptions = {
  instances: () => Iterable<ShellNamedInstance>;
  audit: (event: ShellEvent) => void;
  query?: (sql: string, params?: unknown[]) => Promise<unknown[]>;
  requireFrom?: string;
  onBackgroundError?: BackgroundErrorReport;
};

function indexByName(entries: Iterable<ShellNamedInstance>): Map<string, unknown[]> {
  const byName = new Map<string, unknown[]>();
  for (const { name, instance } of entries) {
    const known = byName.get(name) ?? [];
    if (!known.includes(instance)) {
      byName.set(name, [...known, instance]);
    }
  }
  return byName;
}

export function createShellHandle(options: ShellOptions): ShellHandle {
  const get = (name: string): unknown => {
    const found = indexByName(options.instances()).get(name) ?? [];
    if (found.length !== 1) {
      throw new Error(found.length ? `"${name}" names ${found.length} instances` : `No instance named "${name}"`);
    }
    return found[0];
  };
  return {
    get,
    list: () => [...indexByName(options.instances()).keys()].sort(),
    require: createRequire(options.requireFrom ?? require.main?.filename ?? path.join(process.cwd(), 'index.js')),
    audit: options.audit,
    query: options.query,
    guard: createGuard(
      options.onBackgroundError ?? ((error) => console.error('Admin shell script left a rejected promise:', error)),
    ),
  };
}

/** Makes the process reachable by the relay's scripts; nothing listens until the inspector is opened. */
export function exposeShell(options: ShellOptions): ShellHandle {
  const handle = createShellHandle(options);
  Object.defineProperty(globalThis, SHELL_GLOBAL, { value: handle, configurable: true });
  return handle;
}
