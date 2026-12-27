import { Provider } from '@nestjs/common';
import { Pool } from 'pg';

import { SYNC_DATASOURCE } from '@/providers/syncDataSource';
import { AdminSessionsRepository } from '@/services/database/admin-sessions';
import { DownloadJobsRepository } from '@/services/database/download-jobs';
import { IndexerBookmarksRepository } from '@/services/database/indexer-bookmarks';
import { LibraryTitlesRepository, ShelfOverridesRepository } from '@/services/database/library';
import { ManualNumberingRepository } from '@/services/database/manual-numbering';
import { MediaFactsRepository } from '@/services/database/media-facts';
import { MediasRepository } from '@/services/database/medias';
import { NamingAuditRepository } from '@/services/database/naming-audit';
import { PlannedDownloadsRepository } from '@/services/database/planned-downloads';
import { PlannerFindingsRepository } from '@/services/database/planner-findings';
import {
  PolicyAssessmentsRepository,
  PolicyExemptionsRepository,
  PolicyRefusalsRepository,
  PolicyRulesRepository,
} from '@/services/database/policy';
import { RecyclableTitlesRepository } from '@/services/database/recyclable';
import { RequestStatesRepository } from '@/services/database/request-states';
import { RequestsRepository } from '@/services/database/requests';
import { ScheduledAnnouncementsRepository } from '@/services/database/scheduled-announcements';
import { TicketsRepository } from '@/services/database/tickets';
import { UserActivitiesRepository } from '@/services/database/user-activities';
import { UserMessagesRepository } from '@/services/database/user-messages';
import { UserNotificationsRepository } from '@/services/database/user-notifications';
import { UserSessionsRepository } from '@/services/database/user-sessions';
import { UsersRepository } from '@/services/database/users';

const REPOSITORIES = [
  UsersRepository,
  MediasRepository,
  UserActivitiesRepository,
  RequestsRepository,
  DownloadJobsRepository,
  NamingAuditRepository,
  UserNotificationsRepository,
  UserMessagesRepository,
  AdminSessionsRepository,
  UserSessionsRepository,
  PlannedDownloadsRepository,
  TicketsRepository,
  IndexerBookmarksRepository,
  RequestStatesRepository,
  PlannerFindingsRepository,
  ScheduledAnnouncementsRepository,
  MediaFactsRepository,
  PolicyRulesRepository,
  PolicyExemptionsRepository,
  PolicyAssessmentsRepository,
  PolicyRefusalsRepository,
  LibraryTitlesRepository,
  ShelfOverridesRepository,
  ManualNumberingRepository,
  RecyclableTitlesRepository,
];

export const repositoryProviders: Provider[] = [
  ...REPOSITORIES.map((Repository) => ({
    provide: Repository,
    inject: [SYNC_DATASOURCE],
    useFactory: async (syncDataSource: Pool): Promise<InstanceType<typeof Repository>> =>
      new Repository(syncDataSource),
  })),
];
