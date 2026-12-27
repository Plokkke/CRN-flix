import axios, { AxiosError, AxiosInstance, AxiosResponse, InternalAxiosRequestConfig } from 'axios';
import { range } from 'lodash';
import * as _ from 'lodash';
import { DateTime } from 'luxon';
import { z } from 'zod';

import { createLogger, PluginCache } from '@crn-flix/contracts';
import { logAxiosError, logAxiosRequest, logAxiosResponse, wait } from '@crn-flix/http';

import { ActivityType, TraktMediaType } from './constants';
import {
  authDeviceCtxtSchema,
  deviceTokenSchema,
  hiddenShowSchema,
  lastActivitiesSchema,
  listAdditionSchema,
  lastEpisodeSchema,
  mediaDetailsSchema,
  mediaSchema,
  movieDetailsSchema,
  progressShowSchema,
  ratedMediaSchema,
  seasonDetailsSchema,
  seasonEpisodeSchema,
  seasonSchema,
  showDetailsSchema,
  userListSchema,
  userSettingsSchema,
  watchedShowSchema,
} from './schemas';
import {
  AuthDeviceCtxt,
  AuthDevicePublicCtxt,
  HiddenShow,
  LastActivities,
  Media,
  MediaDetails,
  MediaType,
  MovieDetails,
  ProgressShow,
  ProgressShowNoDetails,
  ReleasedMedia,
  SeasonDetails,
  SeasonEpisode,
  ShowDetails,
  UserAuthCtxt,
  UserSettings,
  WatchedShow,
} from './types';

const ACTIVITY_PATHS_BY_TYPE: Record<ActivityType, string[]> = {
  [ActivityType.All]: ['all'],
  [ActivityType.Watched]: ['movies.watched_at', 'episodes.watched_at'],
  [ActivityType.Rated]: ['movies.rated_at', 'episodes.rated_at', 'shows.rated_at', 'seasons.rated_at'],
  [ActivityType.Hidden]: ['shows.hidden_at', 'seasons.hidden_at', 'movies.hidden_at', 'episodes.hidden_at'],
  [ActivityType.Dropped]: ['shows.dropped_at'],
  [ActivityType.Listed]: ['lists.updated_at'],
  [ActivityType.Watchlisted]: ['watchlist.updated_at'],
  [ActivityType.Favorited]: ['favorites.updated_at'],
};

const HIDDEN_SECTIONS = ['progress_watched', 'dropped'] as const;
type HiddenSection = (typeof HIDDEN_SECTIONS)[number];

const ACTIVITY_BY_HIDDEN_SECTION: Record<HiddenSection, ActivityType> = {
  progress_watched: ActivityType.Hidden,
  dropped: ActivityType.Dropped,
};

/** A list may also hold people: only what can be watched is asked for. */
const LIST_ITEM_TYPES = Object.values(TraktMediaType).join(',');
const LIST_PAGE_SIZE = 250;
/** Trakt's answer once an account limit (titles per list) is reached. */
const ACCOUNT_LIMIT_STATUS = 420;

function releasedOnly(items: unknown): ReleasedMedia[] {
  return mediaDetailsSchema
    .array()
    .parse(items)
    .filter((media: MediaDetails) => {
      const releasedAt = media.type === TraktMediaType.Movie ? media.movie.released : media.show.first_aired;
      return !!releasedAt && releasedAt <= DateTime.now();
    });
}

export const configSchema = z.object({
  host: z.string(),
  clientId: z.string(),
  clientSecret: z.string(),
});

export type Config = z.infer<typeof configSchema>;

async function rateLimitHandler<T, D>(
  response: AxiosResponse<T, D>,
  config: InternalAxiosRequestConfig<D>,
): Promise<AxiosResponse<T, D>> {
  const retryAfter = response.headers['retry-after'];
  const rateLimitHeader = response.headers['x-ratelimit'];
  let waitTime = parseInt(retryAfter, 10);
  if (!waitTime && rateLimitHeader) {
    try {
      const rateLimit = JSON.parse(rateLimitHeader);
      const untilTime = DateTime.fromISO(rateLimit['until']) as DateTime<true>;
      waitTime = untilTime.diffNow().as('seconds');
    } catch {}
  }
  await wait(waitTime * 1000);
  return axios(config);
}

const OUT_OF_BAND_REDIRECT_URI = 'urn:ietf:wg:oauth:2.0:oob';
/** `invalid_grant`: the refresh token was revoked, already used or expired. */
const REFUSED_GRANT_STATUSES = [400, 401];

function toTokens(data: unknown): TraktDeviceAuthResult {
  const tokens = deviceTokenSchema.parse(data);
  // Trakt returns `created_at` (unix s) and `expires_in` (s); compose absolute expiration.
  const expirationMs = (tokens.created_at + tokens.expires_in) * 1000;
  return {
    accessToken: tokens.access_token,
    refreshToken: tokens.refresh_token,
    accessTokenExpiration: new Date(expirationMs).toISOString(),
  };
}

/** Trakt statuses of a show that will air no new episode. */
const FINISHED_STATUSES = ['ended', 'canceled'];
/** New airings are noticed through this refresh: short enough to request an episode soon after it aired. */
const LAST_AIRED_TTL_SECONDS = 15 * 60;

function getAuthorization(user: UserAuthCtxt): string {
  return `Bearer ${user.accessToken}`;
}

function lastActivityOf(activity: ActivityType, lastActivities: LastActivities): DateTime<true> | null {
  const paths = ACTIVITY_PATHS_BY_TYPE[activity];
  const dates = paths
    .map((path) => _.get(lastActivities, path))
    .filter((date): date is DateTime<true> => date !== null);

  if (dates.length === 0) {
    return null;
  }
  return dates.sort((a, b) => b.diff(a).as('seconds'))[0];
}

export type TraktDeviceAuthResult = {
  accessToken: string;
  refreshToken: string;
  /** ISO 8601 absolute expiration, suitable for Jellyfin Trakt plugin config. */
  accessTokenExpiration: string;
};

export class TraktApi {
  private readonly api: AxiosInstance;
  private static readonly logger = createLogger(TraktApi.name);

  constructor(
    private readonly config: Config,
    private readonly cache: PluginCache,
  ) {
    configSchema.parse(config);
    this.api = axios.create({
      baseURL: `https://${config.host}`,
      headers: {
        'trakt-api-version': '2',
        'trakt-api-key': this.config.clientId,
      },
    });

    this.api.interceptors.request.use((request) => {
      logAxiosRequest(TraktApi.logger, request);
      return request;
    });

    this.api.interceptors.response.use(
      (response) => {
        logAxiosResponse(TraktApi.logger, response);
        return response;
      },
      async (error: AxiosError): Promise<unknown> => {
        if (error.response?.status === 429) {
          TraktApi.logger.warn(`Rate limited by Trakt, retrying after backoff`);
          return await rateLimitHandler(error.response, error.config!);
        }
        logAxiosError(TraktApi.logger, error);
        throw error;
      },
    );
  }

  private async requestLastActivities(user: UserAuthCtxt): Promise<LastActivities> {
    return this.cache.withCache(
      `last-activities-${user.id}`,
      async () => {
        const { data } = await this.api.get<LastActivities>('/sync/last_activities', {
          headers: {
            Authorization: getAuthorization(user),
          },
        });

        return lastActivitiesSchema.parse(data);
      },
      60,
    );
  }

  private async cacheKeyFor(user: UserAuthCtxt, activity: ActivityType): Promise<string> {
    const lastActivities = await this.requestLastActivities(user);
    return `${activity}-${user.id}-${lastActivityOf(activity, lastActivities)}`;
  }

  private async withCache<T>(user: UserAuthCtxt, activity: ActivityType, fn: () => Promise<T>): Promise<T> {
    const cacheKey = await this.cacheKeyFor(user, activity);
    return this.cache.withCache(cacheKey, fn);
  }

  private async requestAuthDeviceCtxt(): Promise<AuthDeviceCtxt> {
    const response = await this.api.post<unknown>('/oauth/device/code', { client_id: this.config.clientId });
    return authDeviceCtxtSchema.parse(response.data);
  }

  private async requestDeviceToken(
    code: string,
    interval: number = 1,
    expiresInSeconds: number = 600,
  ): Promise<TraktDeviceAuthResult> {
    // Trakt OAuth device flow polling states (per https://trakt.docs.apiary.io):
    //   400 Pending — user hasn't approved yet; keep polling
    //   404 Not Found — invalid device_code
    //   409 Conflict — already approved for a different app
    //   410 Gone — device_code expired (expires_in elapsed)
    //   418 Teapot — user denied
    //   429 Slow Down — we polled too fast, back off
    let intervalMs = interval * 1000;
    const deadline = Date.now() + expiresInSeconds * 1000;
    let response: AxiosResponse<unknown>;

    while (true) {
      if (Date.now() >= deadline) {
        throw new Error('Trakt device authorization timed out (expires_in elapsed)');
      }
      await wait(intervalMs);
      response = await this.api.post<unknown>(
        '/oauth/device/token',
        {
          client_id: this.config.clientId,
          client_secret: this.config.clientSecret,
          code,
        },
        { validateStatus: null },
      );

      if (response.status === 200) {
        break;
      }
      if (response.status === 400) {
        continue;
      }
      if (response.status === 429) {
        TraktApi.logger.warn('Trakt device token poll rate-limited, doubling interval');
        intervalMs = Math.min(intervalMs * 2, 60_000);
        continue;
      }
      if (response.status === 404) {
        throw new Error('Trakt device authorization failed: invalid device_code');
      }
      if (response.status === 409) {
        throw new Error('Trakt device authorization failed: already used');
      }
      if (response.status === 410) {
        throw new Error('Trakt device authorization expired before user approved');
      }
      if (response.status === 418) {
        throw new Error('Trakt device authorization denied by user');
      }
      throw new Error(`Trakt device authorization failed with status ${response.status}`);
    }

    return toTokens(response.data);
  }

  /** Trades a refresh token for a new pair (Trakt revokes the old one); null when Trakt refuses it. */
  async refreshTokens(refreshToken: string): Promise<TraktDeviceAuthResult | null> {
    const response = await this.api.post<unknown>(
      '/oauth/token',
      {
        refresh_token: refreshToken,
        client_id: this.config.clientId,
        client_secret: this.config.clientSecret,
        redirect_uri: OUT_OF_BAND_REDIRECT_URI,
        grant_type: 'refresh_token',
      },
      { validateStatus: (status) => status === 200 || REFUSED_GRANT_STATUSES.includes(status) },
    );
    return response.status === 200 ? toTokens(response.data) : null;
  }

  private async requestUserSettings(user: UserAuthCtxt): Promise<UserSettings> {
    return this.cache.withCache(
      `user-settings-${user.id}`,
      async () => {
        const response = await this.api.get<unknown>('/users/settings', {
          headers: { Authorization: getAuthorization(user) },
        });
        return userSettingsSchema.parse(response.data);
      },
      60 * 60 * 24,
    );
  }

  /** Movie details carry the runtime the size cap needs; watchlist items already include it when `extended=full`. */
  async requestMovieDetails(movieId: number): Promise<MovieDetails> {
    return this.cache.withCache(
      `movie-details-${movieId}`,
      async () => {
        const response = await this.api.get<unknown>(`/movies/${movieId}`, {
          params: { extended: 'full' },
        });
        return movieDetailsSchema.parse(response.data);
      },
      60 * 60 * 24,
    );
  }

  /** Keyed by the latest airing: the aired episode count must follow a new episode. */
  async requestShowDetails(showId: number): Promise<ShowDetails> {
    return this.cache.withCache(
      `show-details-${showId}-${await this.requestLastAiredAt(showId)}`,
      async () => {
        const response = await this.api.get<unknown>(`/shows/${showId}`, {
          params: { extended: 'full' },
        });
        return showDetailsSchema.parse(response.data);
      },
      60 * 60 * 24,
    );
  }

  async requestShowSeasonsDetails(showId: number): Promise<SeasonDetails[]> {
    return this.cache.withCache(
      `show-seasons-details-${showId}-${await this.requestLastAiredAt(showId)}`,
      async () => {
        const response = await this.api.get<unknown>(`/shows/${showId}/seasons`, {
          params: { extended: 'episodes' },
        });
        return seasonDetailsSchema.array().parse(response.data);
      },
      60 * 60 * 24,
    );
  }

  /** Trakt takes an IMDb id in place of its own; an unknown show has no season. */
  async requestSeasonNumbers(showImdbId: string): Promise<number[]> {
    return this.cache.withCache(
      `season-numbers-${showImdbId}`,
      async () => {
        const response = await this.api.get<unknown>(`/shows/${showImdbId}/seasons`, {
          validateStatus: (status) => status === 200 || status === 404,
        });
        return response.status === 404
          ? []
          : seasonSchema
              .array()
              .parse(response.data)
              .map((season) => season.number);
      },
      60 * 60 * 24,
    );
  }

  /** Trakt takes an IMDb id in place of its own; an unknown show or season is an empty list. */
  async requestSeasonEpisodes(showImdbId: string, seasonNumber: number, language: string): Promise<SeasonEpisode[]> {
    return this.cache.withCache(
      `season-episodes-${showImdbId}-${seasonNumber}-${language}`,
      async () => {
        const response = await this.api.get<unknown>(`/shows/${showImdbId}/seasons/${seasonNumber}`, {
          params: { extended: 'full', translations: language },
          validateStatus: (status) => status === 200 || status === 404,
        });
        return response.status === 404 ? [] : seasonEpisodeSchema.array().parse(response.data);
      },
      60 * 60 * 24,
    );
  }

  async authorizeDevice(
    codeHandler: (ctxt: AuthDevicePublicCtxt) => Promise<void> | void,
  ): Promise<TraktDeviceAuthResult & { id: string }> {
    const authDeviceCtxt = await this.requestAuthDeviceCtxt();

    await codeHandler({
      verification_url: authDeviceCtxt.verification_url,
      user_code: authDeviceCtxt.user_code,
      expires_in: authDeviceCtxt.expires_in,
    });

    const tokenResult = await this.requestDeviceToken(
      authDeviceCtxt.device_code,
      authDeviceCtxt.interval,
      authDeviceCtxt.expires_in,
    );

    const userSettings = await this.requestUserSettings({ id: '', accessToken: tokenResult.accessToken });

    return { ...tokenResult, id: userSettings.user.ids.slug };
  }

  async requestUserWatchlist(user: UserAuthCtxt, released: true): Promise<ReleasedMedia[]>;
  async requestUserWatchlist(user: UserAuthCtxt, released: false): Promise<Media[]>;
  async requestUserWatchlist(user: UserAuthCtxt, released: boolean = false): Promise<ReleasedMedia[] | Media[]> {
    return this.withCache(user, ActivityType.Watchlisted, async () => {
      const response = await this.api.get<unknown>(`/sync/watchlist`, {
        headers: { Authorization: `Bearer ${user.accessToken}` },
        params: released ? { extended: 'full' } : {},
      });
      return released ? releasedOnly(response.data) : z.array(mediaSchema).parse(response.data);
    });
  }

  /**
   * The released titles of the user's own lists whose name starts with `prefix` (case ignored):
   * a list holds a limited number of titles, so one purpose may take several.
   */
  async requestUserLists(user: UserAuthCtxt, prefix: string): Promise<ReleasedMedia[]> {
    return this.withCache(user, ActivityType.Listed, async () => {
      const headers = { Authorization: getAuthorization(user) };
      const slugs = await this.findUserLists(user, prefix);
      const items = await Promise.all(slugs.map((slug) => this.requestListItems(headers, slug)));
      return releasedOnly(items.flat());
    });
  }

  /** Slugs of the user's own lists whose name starts with `prefix` (case ignored), in their order; never cached. */
  async findUserLists(user: UserAuthCtxt, prefix: string): Promise<string[]> {
    const { data } = await this.api.get<unknown>('/users/me/lists', {
      headers: { Authorization: getAuthorization(user) },
    });
    return userListSchema
      .array()
      .parse(data)
      .filter(({ name }) => name.toLowerCase().startsWith(prefix.toLowerCase()))
      .map(({ ids }) => ids.slug);
  }

  /** `full`: the list reached the account's limit; `unknown`: Trakt has no such title. */
  async addToUserList(
    user: UserAuthCtxt,
    slug: string,
    kind: 'movie' | 'show',
    imdbId: string,
  ): Promise<'listed' | 'full' | 'unknown'> {
    try {
      const { data } = await this.api.post<unknown>(
        `/users/me/lists/${slug}/items`,
        { [`${kind}s`]: [{ ids: { imdb: imdbId } }] },
        { headers: { Authorization: getAuthorization(user) } },
      );
      const { added, existing } = listAdditionSchema.parse(data);
      return added.movies + added.shows + existing.movies + existing.shows > 0 ? 'listed' : 'unknown';
    } catch (error) {
      if (axios.isAxiosError(error) && error.response?.status === ACCOUNT_LIMIT_STATUS) {
        return 'full';
      }
      throw error;
    }
  }

  /** Every page: a list read halfway would let go of the titles it missed. */
  private async requestListItems(headers: Record<string, string>, slug: string): Promise<unknown[]> {
    const requestPage = async (page: number) =>
      this.api.get<unknown[]>(`/users/me/lists/${slug}/items/${LIST_ITEM_TYPES}`, {
        headers,
        params: { extended: 'full', page, limit: LIST_PAGE_SIZE },
      });
    const first = await requestPage(1);
    const pageCount = Number(first.headers['x-pagination-page-count'] ?? 1);
    const others = await Promise.all(range(2, pageCount + 1).map(requestPage));
    return [first, ...others].flatMap(({ data }) => data);
  }

  /**
   * Trakt keeps two "not watching anymore" lists: `progress_watched` (hidden from the
   * progress page) and `dropped` (the "Drop" button). Each is cached on its own activity.
   */
  async requestUserHidden(
    user: UserAuthCtxt,
    section: HiddenSection = 'progress_watched',
    type: MediaType = TraktMediaType.Show,
  ): Promise<HiddenShow[]> {
    return this.withCache(user, ACTIVITY_BY_HIDDEN_SECTION[section], async () => {
      const response = await this.api.get<unknown>(`/users/hidden/${section}`, {
        headers: { Authorization: getAuthorization(user) },
        params: { type, limit: 9999 },
      });
      return hiddenShowSchema.array().parse(response.data);
    });
  }

  /** Trakt ids of the shows the user hid or dropped — neither counts as "watching". */
  async listExcludedShowIds(user: UserAuthCtxt): Promise<Set<number>> {
    const sections = await Promise.all(HIDDEN_SECTIONS.map((section) => this.requestUserHidden(user, section)));
    return new Set(sections.flat().map((hidden) => hidden.show.ids.trakt));
  }

  async requestUserWatched(user: UserAuthCtxt, type: MediaType = TraktMediaType.Show): Promise<WatchedShow[]> {
    return this.withCache(user, ActivityType.Watched, async () => {
      const response = await this.api.get<unknown>(`/sync/watched/${type}s`, {
        headers: { Authorization: `Bearer ${user.accessToken}` },
        params: { extended: 'full,noseasons' },
      });
      return watchedShowSchema.array().parse(response.data);
    });
  }

  async requestShowProgress(user: UserAuthCtxt, showId: number): Promise<ProgressShowNoDetails> {
    const lastActivities = await this.requestLastActivities(user);
    const watchedTs = lastActivityOf(ActivityType.Watched, lastActivities);
    const cacheKey = `show-progress-${user.id}-${showId}-${watchedTs}-${await this.requestLastAiredAt(showId)}`;
    return this.cache.withCache(cacheKey, async () => {
      const response = await this.api.get<unknown>(`/shows/${showId}/progress/watched`, {
        headers: { Authorization: getAuthorization(user) },
      });
      return progressShowSchema.parse(response.data);
    });
  }

  /** When the show's latest episode aired (ISO), null before its first one. */
  async requestLastAiredAt(showId: number): Promise<string | null> {
    return this.cache.withCache(
      `show-last-aired-${showId}`,
      async () => {
        const response = await this.api.get<unknown>(`/shows/${showId}/last_episode`, {
          params: { extended: 'full' },
          validateStatus: (status) => status === 200 || status === 204,
        });
        return response.status === 204 ? null : (lastEpisodeSchema.parse(response.data).first_aired?.toISO() ?? null);
      },
      LAST_AIRED_TTL_SECONDS,
    );
  }

  /**
   * The latest airing among the shows the user follows (watched, neither hidden nor dropped, not
   * finished). A new episode changes nothing in the user's own activity, yet it changes their
   * progress: it counts as a progress activity, so the next sync reads the progress again.
   */
  async getLatestFollowedAiring(user: UserAuthCtxt): Promise<DateTime<true> | null> {
    const excludedShowIds = await this.listExcludedShowIds(user);
    const followed = (await this.requestUserWatched(user)).filter(
      ({ show }) => !excludedShowIds.has(show.ids.trakt) && !FINISHED_STATUSES.includes(show.status ?? ''),
    );
    const airings = await Promise.all(followed.map(({ show }) => this.requestLastAiredAt(show.ids.trakt)));
    const dates = airings
      .filter((iso): iso is string => iso !== null)
      .map((iso) => DateTime.fromISO(iso) as DateTime<true>);
    return dates.length ? DateTime.max(...dates)! : null;
  }

  async getWatchingShows(user: UserAuthCtxt): Promise<ProgressShow[]> {
    const excludedShowIds = await this.listExcludedShowIds(user);
    TraktApi.logger.log(`[progress] user ${user.id}: ${excludedShowIds.size} hidden or dropped shows`);

    const allWatchedShows = await this.requestUserWatched(user);
    const watchedShows = allWatchedShows.filter((show) => !excludedShowIds.has(show.show.ids.trakt));
    TraktApi.logger.log(
      `[progress] user ${user.id}: ${allWatchedShows.length} watched shows (${watchedShows.length} after hidden/dropped filter)`,
    );

    // Promise.all: a failed lookup rejects the whole call instead of escaping as an unhandled rejection.
    const progress: ProgressShow[] = await Promise.all(
      watchedShows.map(async (show) => ({
        show: show.show,
        ...(await this.requestShowProgress(user, show.show.ids.trakt)),
      })),
    );

    const eligible = progress.filter((show: ProgressShow) => show.next_episode !== null && show.aired > show.completed);
    TraktApi.logger.log(
      `[progress] user ${user.id}: ${progress.length} progress entries, ${eligible.length} with next episode pending (aired>completed)`,
    );
    for (const p of progress) {
      TraktApi.logger.debug(
        `[progress] "${p.show.title}" (${p.show.ids.trakt}): aired=${p.aired}, completed=${p.completed}, next=${p.next_episode ? `S${p.next_episode.season}E${p.next_episode.number}` : 'none'}`,
      );
    }
    return eligible;
  }

  async requestUserRated(user: UserAuthCtxt, type: MediaType, rates: number[]): Promise<Media[]> {
    return this.withCache(user, ActivityType.Rated, async () => {
      const response = await this.api.get<unknown>(`/sync/ratings/${type}s/${rates.join(',')}`, {
        headers: { Authorization: getAuthorization(user) },
      });
      return ratedMediaSchema.array().parse(response.data);
    });
  }

  async getHighRatedMedias(user: UserAuthCtxt, ratingThreshold: number): Promise<Media[]> {
    if (ratingThreshold < 1 || ratingThreshold > 10) {
      throw new Error('Invalid rating threshold, must be between 1 and 10');
    }
    const rates = range(ratingThreshold, 10 + 1);

    return (
      await Promise.all(
        Object.values(TraktMediaType).map((type): Promise<Media[]> => this.requestUserRated(user, type, rates)),
      )
    ).flat();
  }

  async getLastActivities(user: UserAuthCtxt): Promise<LastActivities> {
    return this.requestLastActivities(user);
  }
}
