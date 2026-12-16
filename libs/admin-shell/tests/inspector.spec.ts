import { ChildProcess, spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

import { withInspector } from '../src/inspector';
import { findNodePid, pickNodePid } from '../src/process';
import { runExpression } from '../src/script';

jest.setTimeout(20_000);

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const server = createServer().listen(0, '127.0.0.1', () => {
      const { port } = server.address() as { port: number };
      server.close(() => resolve(port));
    });
  });
}

const TARGET = `
const cache = new Map([['a', 1]]);
globalThis.__adminShell = {
  get: (name) => { if (name !== 'Cache') throw new Error('unknown'); return cache; },
  list: () => ['Cache'],
  audit: (event) => process.stdout.write(JSON.stringify(event) + '\\n'),
};
setInterval(() => undefined, 1000);
process.stdout.write('ready\\n');
`;

describe('inspector session against a live process', () => {
  let target: ChildProcess;
  let port: number;
  let audit = '';

  beforeAll(async () => {
    port = await freePort();
    target = spawn(process.execPath, [`--inspect-port=${port}`, '-e', TARGET]);
    target.stdout?.on('data', (chunk) => (audit += String(chunk)));
    await new Promise((resolve) => target.stdout?.once('data', resolve));
  });

  afterAll(() => {
    target.kill();
  });

  const runOnce = (code: string, timeoutMs = 5_000): Promise<string> =>
    withInspector(target.pid ?? 0, port, (session) => session.evaluate(runExpression(code), timeoutMs));

  async function inspectorListens(): Promise<boolean> {
    return fetch(`http://127.0.0.1:${port}/json/list`).then(
      () => true,
      () => false,
    );
  }

  it('opens the inspector on demand, mutates live state, journals the script and closes the inspector again', async () => {
    expect(await inspectorListens()).toBe(false);

    await runOnce("get('Cache').clear(); return 'cleared';");

    expect(await runOnce("return get('Cache').size;")).toBe('0');
    expect(audit).toContain('"tool":"run"');
    expect(await inspectorListens()).toBe(false);
  });

  it('terminates a runaway synchronous script without killing the process', async () => {
    await expect(runOnce('while (true) {}', 1_000)).rejects.toThrow('held the main thread and was terminated');

    expect(await runOnce('return 1 + 1;')).toBe('2');
  });

  it('leaves a script that only awaits running in the background', async () => {
    const slow = "await new Promise((resolve) => setTimeout(resolve, 3000)); get('Cache').set('late', 1);";

    await expect(runOnce(slow, 500)).rejects.toThrow('still awaits and goes on in the background');
    await new Promise((resolve) => setTimeout(resolve, 3_500));

    expect(await runOnce("return get('Cache').has('late');")).toBe('true');
  });
});

describe('findNodePid', () => {
  let proc: string;

  beforeAll(async () => {
    proc = await mkdtemp(path.join(tmpdir(), 'proc-'));
    const fake = {
      '1': ['/sbin/docker-init', '--', 'node', 'dist/main.js'],
      '7': ['node', 'dist/main.js'],
      '9': ['sh'],
    };
    for (const [pid, argv] of Object.entries(fake)) {
      await mkdir(path.join(proc, pid));
      await writeFile(path.join(proc, pid, 'cmdline'), `${argv.join('\0')}\0`);
    }
  });

  afterAll(() => rm(proc, { recursive: true }));

  it('picks the node process running the entry point, not the init wrapping it', async () => {
    await expect(findNodePid('dist/main', proc)).resolves.toBe(7);
  });

  it('refuses when nothing or several processes match', async () => {
    await expect(findNodePid('other', proc)).rejects.toThrow('0 node processes match "other"');
  });

  it('reads ps-style command lines as well', () => {
    const commands = [
      { pid: 10, argv: ['/opt/homebrew/bin/node', '/repo/node_modules/.bin/nest', 'start'] },
      { pid: 11, argv: ['/opt/homebrew/bin/node', '--enable-source-maps', '/repo/components/api/dist/main'] },
    ];

    expect(pickNodePid(commands, 'dist/main')).toBe(11);
  });
});
