#!/usr/bin/env node
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';

import { withInspector } from './inspector';
import { handleMessage } from './mcp';
import { findNodePid } from './process';
import { Evaluate, SHELL_INSTRUCTIONS, shellTools } from './tools';

/*
 * MCP server on stdio, run next to the target process (same container, same user):
 *   ssh <host> docker exec -i <container> node node_modules/@crn-flix/admin-shell/dist/relay.js --name <app>
 * Each call opens the target's inspector (SIGUSR1), evaluates, then closes it again.
 */

const { values: options } = parseArgs({
  options: {
    pid: { type: 'string' },
    match: { type: 'string', default: 'dist/main' },
    port: { type: 'string', default: '9229' },
    name: { type: 'string', default: 'admin-shell' },
  },
});

async function evaluateOnce(expression: string, timeoutMs: number): Promise<string> {
  const pid = options.pid ? Number(options.pid) : await findNodePid(options.match);
  return withInspector(pid, Number(options.port), (session) => session.evaluate(expression, timeoutMs));
}

let queue: Promise<unknown> = Promise.resolve();
const evaluate: Evaluate = (expression, timeoutMs) => {
  const next = queue.then(() => evaluateOnce(expression, timeoutMs));
  queue = next.catch(() => undefined);
  return next;
};

const tools = shellTools(evaluate);
const info = { name: options.name, version: '1.0.0', instructions: SHELL_INSTRUCTIONS };

const input = createInterface({ input: process.stdin });
input.on('close', () => queue.finally(() => process.exit(0)));
input.on('line', (line) => {
  if (!line.trim()) {
    return;
  }
  handleMessage(line, info, tools)
    .then((response) => response && process.stdout.write(`${JSON.stringify(response)}\n`))
    .catch((error: unknown) => process.stderr.write(`admin-shell: ${String(error)}\n`));
});
