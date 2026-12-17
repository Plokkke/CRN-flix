import { ToolDefinition } from './mcp';
import { queryExpression, runExpression } from './script';

/** Runs one expression in the target process and returns its text (opens and closes the inspector around it). */
export type Evaluate = (expression: string, timeoutMs: number) => Promise<string>;

const DEFAULT_TIMEOUT_S = 60;
const MAX_TIMEOUT_S = 600;

export const SHELL_INSTRUCTIONS = `A JavaScript console inside a live production process: what you run acts for real, at once.
- Read before you act: first a script that shows what will be touched, then the script that acts, one action per script.
- Act through the app's own services (get('ServiceName').method(...)): they keep the invariants. Write SQL only when asked.
- Mutating in-memory state is for maintenance (clearing a cache); never replace a method: callbacks bound at boot keep the old one.
- Never use the debugger (breakpoints freeze the process). Long work: start it without awaiting and check on it later
  (its rejection is caught and logged by the shell, not fatal).
- Before acting on a request, check who wants it and why: the planner only plans what an admitted requester wants.
- The repository's code is the reference: read the service before calling it.`;

function timeoutOf(args: Record<string, unknown>): number {
  const seconds = typeof args.timeoutSeconds === 'number' ? args.timeoutSeconds : DEFAULT_TIMEOUT_S;
  return Math.min(Math.max(seconds, 1), MAX_TIMEOUT_S) * 1000;
}

function requireString(args: Record<string, unknown>, key: string): string {
  const value = args[key];
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`"${key}" must be a non-empty string`);
  }
  return value;
}

const TIMEOUT_PROPERTY = {
  type: 'number',
  description: `Seconds to wait for the answer (default ${DEFAULT_TIMEOUT_S}, max ${MAX_TIMEOUT_S})`,
};

export function shellTools(evaluate: Evaluate): ToolDefinition[] {
  return [
    {
      name: 'run',
      description:
        'Runs JavaScript in the live process, as the body of an async function: `return` the result (serialized to JSON), ' +
        '`await` freely, `print(...)` adds notes. In scope: `get(name)` a singleton by provider/class name, `list()` every name, ' +
        '`require` rooted at the app, `query(sql, params)` read-only SQL when offered. Every script is journaled in the app logs. ' +
        'A promise left running in the background that later rejects is logged, never fatal to the process.',
      inputSchema: {
        type: 'object',
        properties: { code: { type: 'string', description: 'Function body' }, timeoutSeconds: TIMEOUT_PROPERTY },
        required: ['code'],
      },
      call: (args) => evaluate(runExpression(requireString(args, 'code')), timeoutOf(args)),
    },
    {
      name: 'query',
      description:
        "Read-only SQL through the app's own database pool: a READ ONLY transaction, rolled back, statement timeout. " +
        'Returns the rows. Placeholders $1, $2… take `params`.',
      inputSchema: {
        type: 'object',
        properties: { sql: { type: 'string' }, params: { type: 'array' }, timeoutSeconds: TIMEOUT_PROPERTY },
        required: ['sql'],
      },
      call: (args) =>
        evaluate(
          queryExpression(requireString(args, 'sql'), Array.isArray(args.params) ? args.params : []),
          timeoutOf(args),
        ),
    },
  ];
}
