import { nestInstances, readOnlyQuery } from '../src/adapters';
import { createShellHandle } from '../src/handle';

describe('createShellHandle', () => {
  const one = {};
  const handle = createShellHandle({
    instances: () => [
      { name: 'Planner', instance: one },
      { name: 'Planner', instance: one },
      { name: 'Twice', instance: {} },
      { name: 'Twice', instance: {} },
    ],
    audit: () => undefined,
  });

  it('finds a singleton by name, the same instance seen twice counting once', () => {
    expect(handle.get('Planner')).toBe(one);
    expect(handle.list()).toEqual(['Planner', 'Twice']);
  });

  it('refuses an unknown or ambiguous name', () => {
    expect(() => handle.get('Nope')).toThrow('No instance named "Nope"');
    expect(() => handle.get('Twice')).toThrow('"Twice" names 2 instances');
  });
});

describe('nestInstances', () => {
  it('lists the resolved providers and controllers of every module by token and class name', () => {
    class JellyfinPlayer {}
    const service = {};
    const controller = {};
    const player = new JellyfinPlayer();
    const modules = new Map([
      [
        'AppModule',
        {
          providers: new Map<unknown, { name: unknown; instance: unknown }>([
            ['Service', { name: 'Service', instance: service }],
            ['Scoped', { name: 'Scoped', instance: undefined }],
            ['PLAYER', { name: Symbol('Player'), instance: player }],
          ]),
          controllers: new Map([['Ctrl', { name: 'Ctrl', instance: controller }]]),
        },
      ],
    ]);

    expect(nestInstances(modules)).toEqual([
      { name: 'Service', instance: service },
      { name: 'Player', instance: player },
      { name: 'JellyfinPlayer', instance: player },
      { name: 'Ctrl', instance: controller },
    ]);
  });
});

describe('readOnlyQuery', () => {
  it('runs the SQL in a read-only transaction, always rolled back and released', async () => {
    const sent: string[] = [];
    const release = jest.fn();
    const client = {
      query: jest.fn(async (sql: string) => {
        sent.push(sql);
        if (sql.startsWith('UPDATE')) {
          throw new Error('cannot execute UPDATE in a read-only transaction');
        }
        return { rows: [{ ok: true }] };
      }),
      release,
    };
    const query = readOnlyQuery({ connect: async () => client }, 5_000);

    await expect(query('SELECT 1')).resolves.toEqual([{ ok: true }]);
    await expect(query('UPDATE medias SET title = NULL')).rejects.toThrow('read-only transaction');

    expect(sent.filter((sql) => sql === 'BEGIN READ ONLY')).toHaveLength(2);
    expect(sent.filter((sql) => sql === 'ROLLBACK')).toHaveLength(2);
    expect(sent).toContain('SET LOCAL statement_timeout = 5000');
    expect(release).toHaveBeenCalledTimes(2);
  });
});
