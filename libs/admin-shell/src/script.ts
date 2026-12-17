import { SHELL_GLOBAL } from './handle';
import { SERIALIZER_SOURCE } from './serialize';

export const MAX_OUTPUT_LENGTH = 60_000;

/**
 * Every expression sent to the process: find the shell, journal the call in the app's logs, return JSON text.
 * The work starts in its own macrotask: code still running inside the inspector's evaluate call cannot be
 * interrupted, code running after it can (`Runtime.terminateExecution`).
 */
function wrap(tool: string, source: string, body: string): string {
  return `(async () => {
await new Promise((resolve) => setImmediate(resolve));
${SERIALIZER_SOURCE}
const shell = globalThis[${JSON.stringify(SHELL_GLOBAL)}];
if (!shell) {
  throw new Error('This process exposes no admin shell: exposeShell() was never called');
}
shell.audit({ tool: ${JSON.stringify(tool)}, source: ${JSON.stringify(source)} });
${body}
})()`;
}

/** The agent's code runs as the body of an async function: `return` gives the result, `print` adds notes. */
export function runExpression(code: string): string {
  return wrap(
    'run',
    code,
    `const printed = [];
const print = (...values) => { printed.push(values.length === 1 ? values[0] : values); };
const { get, list, require, query } = shell;
const guard = shell.guard ?? ((run) => run());
const result = await guard(async () => {
${code}
});
return toJsonText(printed.length ? { result, printed } : result, ${MAX_OUTPUT_LENGTH});`,
  );
}

export function queryExpression(sql: string, params: unknown[]): string {
  return wrap(
    'query',
    sql,
    `if (!shell.query) {
  throw new Error('This process offers no SQL query');
}
return toJsonText(await shell.query(${JSON.stringify(sql)}, ${JSON.stringify(params)}), ${MAX_OUTPUT_LENGTH});`,
  );
}
