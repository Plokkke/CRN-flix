import { Controller, INestApplication, Injectable, Module } from '@nestjs/common';
import { Test } from '@nestjs/testing';

import { SHELL_GLOBAL, ShellHandle } from '@crn-flix/admin-shell';

import { SYNC_DATASOURCE } from '@/providers/syncDataSource';
import { exposeAdminShell } from '@/services/admin-shell';

@Injectable()
class LibraryCache {
  readonly entries = new Map<string, string>();
}

@Controller()
class LibraryController {}

@Module({ providers: [LibraryCache], controllers: [LibraryController], exports: [LibraryCache] })
class LibraryModule {}

describe('exposeAdminShell', () => {
  let app: INestApplication;
  const sent: string[] = [];
  const pool = {
    connect: async () => ({
      query: async (sql: string) => {
        sent.push(sql);
        return { rows: [{ answer: 42 }] };
      },
      release: () => undefined,
    }),
  };

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      imports: [LibraryModule],
      providers: [{ provide: SYNC_DATASOURCE, useValue: pool }],
    }).compile();
    app = module.createNestApplication({ logger: false });
    await app.init();
    exposeAdminShell(app);
  });

  afterAll(async () => {
    Reflect.deleteProperty(globalThis, SHELL_GLOBAL);
    await app.close();
  });

  const shell = (): ShellHandle => Reflect.get(globalThis, SHELL_GLOBAL) as ShellHandle;

  it('reaches the very singletons of the running app by name', () => {
    expect(shell().get('LibraryCache')).toBe(app.get(LibraryCache));
    expect(shell().list()).toEqual(expect.arrayContaining(['LibraryCache', 'LibraryController', SYNC_DATASOURCE]));
  });

  it('queries the engine database in a read-only transaction', async () => {
    await expect(shell().query?.('SELECT 42 AS answer')).resolves.toEqual([{ answer: 42 }]);
    expect(sent).toEqual(['BEGIN READ ONLY', 'SET LOCAL statement_timeout = 30000', 'SELECT 42 AS answer', 'ROLLBACK']);
  });
});
