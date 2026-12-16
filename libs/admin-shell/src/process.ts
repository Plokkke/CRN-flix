import { execFile } from 'node:child_process';
import { access, readdir, readFile } from 'node:fs/promises';
import * as path from 'node:path';
import { promisify } from 'node:util';

type Command = { pid: number; argv: string[] };

async function procCommands(procRoot: string): Promise<Command[]> {
  const pids = (await readdir(procRoot)).filter((entry) => /^\d+$/.test(entry));
  return Promise.all(
    pids.map(async (pid) => ({
      pid: Number(pid),
      argv: (await readFile(path.join(procRoot, pid, 'cmdline'), 'utf8').catch(() => '')).split('\0'),
    })),
  );
}

/** Without /proc (macOS): arguments split on spaces, enough to recognize a node entry point. */
async function psCommands(): Promise<Command[]> {
  const { stdout } = await promisify(execFile)('ps', ['-A', '-o', 'pid=,command=']);
  return stdout
    .split('\n')
    .map((line) => line.trim().split(/\s+/))
    .filter(([pid]) => /^\d+$/.test(pid ?? ''))
    .map(([pid, ...argv]) => ({ pid: Number(pid), argv }));
}

export function pickNodePid(commands: Command[], match: string): number {
  const found = commands.filter(
    ({ pid, argv }) =>
      pid !== process.pid &&
      path.basename(argv[0] ?? '') === 'node' &&
      argv.slice(1).some((arg) => arg.includes(match)),
  );
  if (found.length !== 1) {
    throw new Error(`${found.length} node processes match "${match}": narrow --match or pass --pid`);
  }
  return found[0].pid;
}

/** The process to signal: the `node` process whose arguments contain `match` (not an init wrapping it). */
export async function findNodePid(match: string, procRoot = '/proc'): Promise<number> {
  const hasProc = await access(procRoot).then(
    () => true,
    () => false,
  );
  return pickNodePid(hasProc ? await procCommands(procRoot) : await psCommands(), match);
}
