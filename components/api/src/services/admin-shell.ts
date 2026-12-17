import { INestApplication, Logger } from '@nestjs/common';
import { ModulesContainer } from '@nestjs/core';
import { Pool } from 'pg';

import { exposeShell, nestInstances, readOnlyQuery } from '@crn-flix/admin-shell';

import { SYNC_DATASOURCE } from '@/providers/syncDataSource';

/** Lets the admin shell (knowledge/admin-shell.md) reach the engine's singletons and its database, read-only. */
export function exposeAdminShell(app: INestApplication): void {
  const logger = new Logger('AdminShell');
  const modules = app.get(ModulesContainer);
  exposeShell({
    instances: () => nestInstances(modules),
    audit: ({ tool, source }) => logger.warn(`Admin shell ${tool}:\n${source}`),
    query: readOnlyQuery(app.get<string, Pool>(SYNC_DATASOURCE)),
    onBackgroundError: (error) =>
      logger.error(
        `Admin shell script left a rejected promise: ${error instanceof Error ? error.stack : String(error)}`,
      ),
  });
}
