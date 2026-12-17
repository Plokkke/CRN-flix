import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';

import { ModuleKind, transpileModule } from 'typescript';

/*
 * Jest runs tests with its own `process` stand-in, so unhandled rejections are observed in a real
 * child process: the guard module, transpiled as is, next to a scenario printing what happened.
 */
const SCENARIO = `
const { createGuard } = require('./guard');
const seen = [];
process.on('unhandledRejection', (error) => seen.push('process: ' + error.message));
const guard = createGuard((error) => seen.push('reported: ' + error.message));
const settle = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const rejectLater = (message) => new Promise((_, reject) => setTimeout(() => reject(new Error(message)), 10));
(async () => {
  seen.push('returned: ' + (await guard(async () => { rejectLater('left behind'); return 'done'; })));
  await guard(async () => {
    await settle(5);
    (async () => { await settle(5); throw new Error('continuation'); })();
  });
  await guard(async () => { throw new Error('script failed'); }).catch((error) => seen.push('thrown: ' + error.message));
  rejectLater('outside a script');
  await settle(100);
  console.log(JSON.stringify(seen));
})();
`;

describe('createGuard in a real process', () => {
  let dir: string;

  beforeAll(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'guard-'));
    const source = await readFile(path.join(__dirname, '../src/guard.ts'), 'utf8');
    await writeFile(
      path.join(dir, 'guard.js'),
      transpileModule(source, { compilerOptions: { module: ModuleKind.CommonJS } }).outputText,
    );
    await writeFile(path.join(dir, 'scenario.js'), SCENARIO);
  });

  afterAll(() => rm(dir, { recursive: true }));

  it('reports what scripts leave rejecting, lets their own failure through and leaves other rejections alone', async () => {
    const { stdout } = await promisify(execFile)(process.execPath, [path.join(dir, 'scenario.js')]);

    expect([...JSON.parse(stdout)].sort()).toEqual([
      'process: outside a script',
      'reported: continuation',
      'reported: left behind',
      'returned: done',
      'thrown: script failed',
    ]);
  });
});
