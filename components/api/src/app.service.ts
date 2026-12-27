import { Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { SchedulerRegistry } from '@nestjs/schedule';
import { CronJob } from 'cron';

import { Downloader, Player } from '@crn-flix/contracts';

import { Config } from '@/app.module';
import { Listener } from '@/helpers/events';
import { DOWNLOADER } from '@/providers/downloader';
import { PLAYER } from '@/providers/player';
import { ScheduledAnnouncementsService } from '@/services/announcements/scheduled';
import { CatalogSyncService } from '@/services/catalog/sync';
import {
  DownloadJobEntity,
  DownloadJobEvents,
  DownloadJobsRepository,
  DownloadJobStatus,
  DownloadJobStatusChangedEvent,
} from '@/services/database/download-jobs';
import { PlannedDownloadEvents, PlannedDownloadsRepository } from '@/services/database/planned-downloads';
import { RecyclableTitlesRepository } from '@/services/database/recyclable';
import {
  RequestCreatedEvent,
  RequestEntity,
  RequestEvents,
  RequestsRepository,
  RequestStatus,
  RequestStatusChangedEvent,
  UserJoinedRequestEvent,
  UserLeftRequestEvent,
} from '@/services/database/requests';
import { UserNotificationsRepository } from '@/services/database/user-notifications';
import { UsersRepository } from '@/services/database/users';
import { onlyKeeps } from '@/services/library/keep';
import { LibraryShelves } from '@/services/library/shelves';
import { MediaFactsService } from '@/services/media-facts';
import { MediaTitlesService } from '@/services/media-titles';
import { isUserNotifiableStatus } from '@/services/messaging/user';
import { AllUserMessaging, messagingContextOf } from '@/services/messaging/user/all';
import { NotificationRedeliveryService } from '@/services/messaging/user/redelivery';
import { PlannerService } from '@/services/planner/planner';
import { PlayerSyncService } from '@/services/player-sync';
import { PolicyGate } from '@/services/policy/gate';
import { PolicyService } from '@/services/policy/policy';
import { PolicyRefusalNotices } from '@/services/policy/refusal-notices';
import { PostDownloadPipeline } from '@/services/post-download-pipeline';
import { downloadActionResolution, isIdentificationError } from '@/services/tickets/auto-resolve';
import { TICKET_ID_METADATA_KEY, TicketCategory } from '@/services/tickets/model';
import { actionTitle } from '@/services/tickets/presenter';
import { TicketReconcilerService } from '@/services/tickets/reconciler';
import { TicketService } from '@/services/tickets/ticket.service';

@Injectable()
export class AppService implements OnModuleInit, OnModuleDestroy {
  private static readonly logger: Logger = new Logger(AppService.name);

  private listeners: Listener[] = [];

  private isRunning = false;

  private pendingEvents = new Set<Promise<unknown>>();

  constructor(
    readonly config: ConfigService<Config, true>,
    private readonly schedulerRegistry: SchedulerRegistry,
    private readonly catalogSync: CatalogSyncService,
    private readonly playerSync: PlayerSyncService,
    private readonly planner: PlannerService,
    private readonly ticketService: TicketService,
    private readonly ticketReconciler: TicketReconcilerService,
    @Inject(PLAYER) private readonly player: Player,
    private readonly messaging: AllUserMessaging,
    private readonly usersRepository: UsersRepository,
    private readonly requestsRepository: RequestsRepository,
    private readonly plannedDownloads: PlannedDownloadsRepository,
    private readonly userNotifications: UserNotificationsRepository,
    @Inject(DOWNLOADER) private readonly downloader: Downloader,
    private readonly postDownloadPipeline: PostDownloadPipeline,
    private readonly downloadJobs: DownloadJobsRepository,
    private readonly mediaTitles: MediaTitlesService,
    private readonly mediaFacts: MediaFactsService,
    private readonly policy: PolicyService,
    private readonly policyGate: PolicyGate,
    private readonly policyRefusalNotices: PolicyRefusalNotices,
    private readonly libraryShelves: LibraryShelves,
    private readonly recyclableTitles: RecyclableTitlesRepository,
    private readonly redelivery: NotificationRedeliveryService,
    private readonly scheduledAnnouncements: ScheduledAnnouncementsService,
  ) {}

  onModuleInit(): void {
    this.listeners.push(
      this.listenRequestsEvents(),
      this.listenDownloadJobEvents(),
      this.listenPlannedDownloadEvents(),
    );

    void this.shelveLibrary();

    if (process.env.NODE_ENV === 'production') {
      this.registerCronJob('library-shelves-job', '*/15 * * * *', () => this.libraryShelves.reconcile());
      this.registerCronJob('catalog-sync-job', '*/5 * * * *', () => this.runSync());
      this.registerCronJob('planner-job', '0 * * * *', () => this.planner.runAll());
      this.registerCronJob('player-sync-job', '*/15 * * * *', () => this.playerSync.sync());
      this.registerCronJob('ticket-sync-job', '*/5 * * * *', () => this.ticketReconciler.sync());
      this.registerCronJob('media-titles-job', '20 * * * *', () => this.mediaTitles.backfill());
      this.registerCronJob('media-facts-job', '40 * * * *', () => this.mediaFacts.refresh());
      this.registerCronJob('policy-assessment-job', '*/10 * * * *', () => this.policy.refresh());
      this.registerCronJob('policy-refusal-notices-job', '*/5 * * * *', () => this.policyRefusalNotices.notify());
      this.registerCronJob('notification-redelivery-job', '*/5 * * * *', () => this.redelivery.redeliver());
      this.registerCronJob('scheduled-announcements-job', '* * * * *', () => this.scheduledAnnouncements.sendDue());
    }
  }

  async onModuleDestroy(): Promise<void> {
    for (const [key, job] of this.schedulerRegistry.getCronJobs()) {
      job.stop();
      this.schedulerRegistry.deleteCronJob(key);
    }

    for (const listener of this.listeners) {
      listener.cleanup();
    }

    while (this.pendingEvents.size > 0) {
      AppService.logger.log(`Waiting for ${this.pendingEvents.size} pending events to complete...`);
      await Promise.allSettled(Array.from(this.pendingEvents));
    }
  }

  /** Off the boot path: the historical library moves into the store, then the shelves catch up. */
  private async shelveLibrary(): Promise<void> {
    try {
      await this.libraryShelves.adopt();
      await this.libraryShelves.reconcile();
    } catch (error) {
      AppService.logger.error(`Shelving the library failed: ${error instanceof Error ? error.message : error}`);
    }
  }

  private async runSync(): Promise<void> {
    if (this.isRunning) {
      AppService.logger.warn('Sync already in progress, skipping');
      return;
    }

    this.isRunning = true;
    try {
      await this.catalogSync.sync();
      await this.recyclableTitles.refresh();
    } catch (error) {
      AppService.logger.error(`Sync failed: ${error instanceof Error ? error.message : error}`);
      if (error instanceof Error && error.stack) {
        AppService.logger.debug(error.stack);
      }
    } finally {
      this.isRunning = false;
    }
  }

  private async schedulePlannerPassForRequest(requestId: string): Promise<void> {
    const request = await this.requestsRepository.get(requestId);
    if (request?.media) {
      this.planner.schedulePassForMedia(request.media);
    }
  }

  /** Availability is told neither to a requester the policies refuse the title to, nor to who turned these notices off. */
  private async notifiableUserIds(request: RequestEntity): Promise<string[]> {
    const userIds = request.userRequests?.map((user) => user.userId) ?? [];
    if (request.status !== RequestStatus.Fulfilled) {
      return userIds;
    }
    const muted = new Set(
      (await this.usersRepository.list()).filter((user) => !user.availabilityNotices).map((user) => user.id),
    );
    const told = userIds.filter((userId) => !muted.has(userId));
    if (!request.media?.imdbId) {
      return told;
    }
    const admitted = await this.policyGate.admittedUserIds(request.media.imdbId, userIds);
    return told.filter((userId) => admitted.has(userId));
  }

  private listenRequestsEvents(): Listener<RequestEvents> {
    return this.requestsRepository.listen({
      created: (event: RequestCreatedEvent) =>
        this.trackEvent(() => this.schedulePlannerPassForRequest(event.requestId)),
      statusChange: (event: RequestStatusChangedEvent) =>
        this.trackEvent(async () => {
          AppService.logger.log(`Status change event: ${event.requestId} (${event.oldStatus} → ${event.newStatus})`);
          const request = await this.requestsRepository.get(event.requestId);
          if (!request) {
            AppService.logger.warn(`Request ${event.requestId} not found for status change event`);
            return;
          }

          // The planner reconciles with observed reality: fulfilled and rejected are
          // external facts; pending/missing oscillations are its own doing.
          if (request.status === RequestStatus.Fulfilled || request.status === RequestStatus.Rejected) {
            if (request.media) {
              this.planner.schedulePassForMedia(request.media);
            }
          }

          if (!isUserNotifiableStatus(request.status)) {
            AppService.logger.debug(
              `Skipping user notifications for request ${event.requestId} (status ${request.status} is transient)`,
            );
            return;
          }

          const userIds = await this.notifiableUserIds(request);
          AppService.logger.log(`Notifying ${userIds.length} users for request ${event.requestId}`);
          for (const userId of userIds) {
            const user = await this.usersRepository.get(userId);
            if (!user) {
              AppService.logger.warn(`User ${userId} not found for notification`);
              continue;
            }

            if (await this.userNotifications.wasSent({ userId, mediaId: request.mediaId, status: request.status })) {
              AppService.logger.debug(`User ${user.name} already notified for ${request.mediaId} (${request.status})`);
              continue;
            }

            AppService.logger.debug(`Notifying user ${user.name} (${user.messagingKey}:${user.messagingId})`);
            await this.messaging.requestUpdated(messagingContextOf(user), request);
          }
        }),
      userJoined: (event: UserJoinedRequestEvent) =>
        this.trackEvent(async () => {
          const user = await this.usersRepository.get(event.userId);
          const request = await this.requestsRepository.get(event.requestId);
          if (!request || !user) {
            return;
          }

          if (request.media) {
            this.planner.schedulePassForMedia(request.media);
          }

          if (!isUserNotifiableStatus(request.status)) {
            AppService.logger.debug(
              `Skipping user notifications for request ${event.requestId} (status ${request.status} is transient)`,
            );
            return;
          }

          if (onlyKeeps(request, event.userId)) {
            return;
          }

          if (!(await this.notifiableUserIds(request)).includes(event.userId)) {
            return;
          }

          const key = { userId: event.userId, mediaId: request.mediaId, status: request.status };
          if (await this.userNotifications.wasSent(key)) {
            AppService.logger.debug(`User ${user.name} already notified for ${request.mediaId} (${request.status})`);
            return;
          }

          await this.messaging.requestUpdated(messagingContextOf(user), request);
        }),
      userLeft: (event: UserLeftRequestEvent) =>
        this.trackEvent(async () => {
          const request = await this.requestsRepository.get(event.requestId);
          if (!request) {
            return;
          }

          if (request.media) {
            this.planner.schedulePassForMedia(request.media);
          }

          const deletableStatuses = [RequestStatus.Missing, RequestStatus.Pending];
          if (request.userRequests?.length === 0 && deletableStatuses.includes(request.status)) {
            await this.requestsRepository.removeRequest(request.mediaId);
          }
        }),
    });
  }

  /** Every planner action lives as a ticket; its lifecycle drives the ticket's. */
  private listenPlannedDownloadEvents(): Listener<PlannedDownloadEvents> {
    return this.plannedDownloads.listen({
      created: ({ actionId }) =>
        this.trackEvent(async () => {
          const action = await this.plannedDownloads.get(actionId);
          if (action) {
            await this.ticketService.open(
              TicketCategory.DownloadAction,
              { type: 'planned_download', id: actionId },
              { actionId },
              { title: actionTitle(action) },
            );
          }
        }),
      statusChange: ({ actionId, oldStatus, newStatus }) =>
        this.trackEvent(async () => {
          AppService.logger.log(`Action ${actionId}: ${oldStatus} → ${newStatus}`);
          const action = await this.plannedDownloads.get(actionId);
          if (!action) {
            return;
          }

          const { close, resolution } = downloadActionResolution(action.status, action.coveredStatuses);
          if (close) {
            await this.ticketService.resolveBySubject(
              TicketCategory.DownloadAction,
              'planned_download',
              actionId,
              resolution ?? newStatus,
            );
            return;
          }
          await this.ticketService.recordSystemEventForSubject(
            TicketCategory.DownloadAction,
            'planned_download',
            actionId,
            `Statut : ${oldStatus} → ${newStatus}`,
          );
        }),
      labelChange: ({ actionId, oldLabel, newLabel }) =>
        this.trackEvent(async () => {
          await this.ticketService.recordSystemEventForSubject(
            TicketCategory.DownloadAction,
            'planned_download',
            actionId,
            `Priorité : ${oldLabel} → ${newLabel}`,
          );
        }),
    });
  }

  private listenDownloadJobEvents(): Listener<DownloadJobEvents> {
    return this.downloadJobs.listen({
      created: ({ jobId }) =>
        this.trackEvent(async () => {
          AppService.logger.log(`New download job created: ${jobId}`);
          await this.postDownloadPipeline.processJob(jobId);
        }),
      statusChange: (event: DownloadJobStatusChangedEvent) =>
        this.trackEvent(async () => {
          const job = await this.downloadJobs.get(event.jobId);
          if (!job) {
            return;
          }

          if (event.newStatus === DownloadJobStatus.Failed) {
            await this.openJobFailureTicket(job);
          } else if (event.newStatus === DownloadJobStatus.Completed) {
            await this.onJobCompleted(job);
          }
        }),
    });
  }

  private async openJobFailureTicket(job: DownloadJobEntity): Promise<void> {
    AppService.logger.warn(`Download job ${job.id} failed: ${job.errorMessage}`);
    const failedFiles = job.sourcePaths.map((p) => p.split('/').pop()).filter(Boolean) as string[];
    const errorMessage = job.errorMessage ?? 'Unknown error';
    const packageName = job.packageName || 'unknown';

    if (isIdentificationError(errorMessage)) {
      await this.ticketService.open(
        TicketCategory.IdentificationFailure,
        { type: 'download_job', id: job.id },
        {
          jobId: job.id,
          packageName,
          failedFiles: failedFiles.length > 0 ? failedFiles : [packageName],
          errorMessage,
        },
        { title: `Identification échouée — ${packageName}` },
      );
      return;
    }

    // Dead-letter: no automated recovery, but at least it now has an identity and a timeline.
    await this.ticketService.open(
      TicketCategory.PipelineFailure,
      { type: 'download_job', id: job.id },
      { jobId: job.id, fileNames: failedFiles.join(', ') || packageName, failedStep: job.status, errorMessage },
      { title: `Échec pipeline — ${packageName}` },
    );
  }

  private async onJobCompleted(job: DownloadJobEntity): Promise<void> {
    AppService.logger.log(`Download job ${job.id} completed`);
    await this.player.refreshLibrary();
    await this.requestsRepository.fulfillByJobId(job.id);
    this.downloader.remove(job.sourceId);

    await this.ticketService.resolveBySubject(
      TicketCategory.IdentificationFailure,
      'download_job',
      job.id,
      'Identification aboutie',
    );

    const ticketId = job.metadata?.[TICKET_ID_METADATA_KEY];
    if (ticketId) {
      await this.ticketService.resolveById(ticketId, 'Téléchargement abouti');
    }
  }

  private registerCronJob(name: string, cronExpression: string, handler: () => Promise<void>): void {
    const job = new CronJob(cronExpression, async () => {
      try {
        await handler();
      } catch (error) {
        AppService.logger.error(`Job "${name}" failed: ${error instanceof Error ? error.message : error}`);
      }
    });
    this.schedulerRegistry.addCronJob(name, job);
    job.start();
  }

  private trackEvent<T>(eventHandler: () => Promise<T>): Promise<T> {
    const eventPromise = eventHandler();
    eventPromise.finally(() => this.pendingEvents.delete(eventPromise));
    this.pendingEvents.add(eventPromise);
    return eventPromise;
  }
}
