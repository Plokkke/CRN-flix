import { ShellNamedInstance } from './handle';

type NestWrapper = { name: unknown; instance: unknown };
type NestModule = { providers: Map<unknown, NestWrapper>; controllers: Map<unknown, NestWrapper> };

function namesOf({ name, instance }: NestWrapper): string[] {
  const token = typeof name === 'symbol' ? (name.description ?? String(name)) : String(name);
  const className = (instance as object).constructor?.name;
  return className && className !== 'Object' && className !== token ? [token, className] : [token];
}

/**
 * Every resolved singleton of a Nest app, by provider token and by class name (`Symbol('Player')` and
 * `JellyfinPlayer` both reach the player). Takes the app's `ModulesContainer` (`app.get(ModulesContainer)`)
 * so this lib needs no Nest dependency.
 */
export function nestInstances(modules: { values(): Iterable<NestModule> }): ShellNamedInstance[] {
  return [...modules.values()]
    .flatMap((module) => [...module.providers.values(), ...module.controllers.values()])
    .filter((wrapper) => wrapper.instance !== null && wrapper.instance !== undefined)
    .flatMap((wrapper) => namesOf(wrapper).map((name) => ({ name, instance: wrapper.instance })));
}

type PoolClient = { query(sql: string, params?: unknown[]): Promise<{ rows: unknown[] }>; release(): void };

/** SQL that cannot write: a READ ONLY transaction, rolled back, with a statement timeout. */
export function readOnlyQuery(pool: { connect(): Promise<PoolClient> }, timeoutMs = 30_000) {
  return async (sql: string, params: unknown[] = []): Promise<unknown[]> => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN READ ONLY');
      await client.query(`SET LOCAL statement_timeout = ${Math.trunc(timeoutMs)}`);
      return (await client.query(sql, params)).rows;
    } finally {
      await client.query('ROLLBACK').catch(() => undefined);
      client.release();
    }
  };
}
