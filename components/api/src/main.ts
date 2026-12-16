import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { WinstonModule } from 'nest-winston';

import { configureAppModule } from '@/app.module';
import { loadEnv } from '@/environment';
import { installShutdownHandlers } from '@/helpers/shutdown';
import { exposeAdminShell } from '@/services/admin-shell';
import { logger } from '@/services/logger';
import { routePluginLogsToNest } from '@/services/logger/plugins';

(async () => {
  routePluginLogsToNest();
  const env = loadEnv();

  const app = await NestFactory.create<NestExpressApplication>(configureAppModule(env), {
    logger: WinstonModule.createLogger({
      instance: logger,
    }),
  });

  app.enableShutdownHooks();
  installShutdownHandlers(app);

  await app.init();
  exposeAdminShell(app);
  await app.listen(env.server.port);
})();
