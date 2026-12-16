import { createShellHandle, SHELL_GLOBAL, ShellEvent } from '../src/handle';
import { queryExpression, runExpression } from '../src/script';
import { toJsonText } from '../src/serialize';

class Library {
  titles = new Map([['tt1', { folder: 'A (2001)' }]]);
}

function installShell(query?: (sql: string, params?: unknown[]) => Promise<unknown[]>): ShellEvent[] {
  const audited: ShellEvent[] = [];
  const handle = createShellHandle({
    instances: () => [{ name: 'Library', instance: new Library() }],
    audit: (event) => audited.push(event),
    query,
  });
  Object.defineProperty(globalThis, SHELL_GLOBAL, { value: handle, configurable: true });
  return audited;
}

const evaluate = (expression: string): Promise<string> => (0, eval)(expression);

afterEach(() => {
  Reflect.deleteProperty(globalThis, SHELL_GLOBAL);
});

describe('runExpression', () => {
  it('runs the code with the shell in scope, journals it and serializes what it returns', async () => {
    const audited = installShell();
    const code = "print('hi'); return get('Library').titles;";

    const text = await evaluate(runExpression(code));

    expect(JSON.parse(text)).toEqual({ result: { Map: [['tt1', { folder: 'A (2001)' }]] }, printed: ['hi'] });
    expect(audited).toEqual([{ tool: 'run', source: code }]);
  });

  it('fails when the process exposes no shell', async () => {
    await expect(evaluate(runExpression('return 1;'))).rejects.toThrow('exposes no admin shell');
  });

  it('lets an error thrown by the code through', async () => {
    installShell();
    await expect(evaluate(runExpression("return get('Nope');"))).rejects.toThrow('No instance named "Nope"');
  });
});

describe('queryExpression', () => {
  it('hands the SQL and its parameters to the process query', async () => {
    const query = jest.fn().mockResolvedValue([{ id: 1 }]);
    installShell(query);

    const text = await evaluate(queryExpression('SELECT $1::int AS id', [1]));

    expect(JSON.parse(text)).toEqual([{ id: 1 }]);
    expect(query).toHaveBeenCalledWith('SELECT $1::int AS id', [1]);
  });

  it('fails when the process offers no query', async () => {
    installShell();
    await expect(evaluate(queryExpression('SELECT 1', []))).rejects.toThrow('offers no SQL query');
  });
});

describe('toJsonText', () => {
  it('makes classes, sets, dates, bigints, errors and repeated references readable', () => {
    const shared = { a: 1 };
    const value = {
      at: new Date('2026-12-16T00:00:00Z'),
      n: 2n,
      set: new Set([1]),
      lib: new Library(),
      shared,
      again: shared,
    };

    expect(JSON.parse(toJsonText(value, 10_000))).toEqual({
      at: '2026-12-16T00:00:00.000Z',
      n: '2n',
      set: [1],
      lib: { __class: 'Library', titles: { Map: [['tt1', { folder: 'A (2001)' }]] } },
      shared: { a: 1 },
      again: '[Seen above]',
    });
    expect(JSON.parse(toJsonText(new TypeError('boom'), 10_000))).toMatchObject({
      error: 'TypeError',
      message: 'boom',
    });
  });

  it('truncates long output and says how much is left', () => {
    expect(toJsonText('x'.repeat(50), 10)).toBe('"xxxxxxxxx\n… (42 more characters)');
  });
});
