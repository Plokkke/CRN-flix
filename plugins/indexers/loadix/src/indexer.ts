import axios from 'axios';
import { z } from 'zod';

import {
  CandidateScope,
  createLogger,
  EnginePreferences,
  Indexer,
  IndexerBookmark,
  IndexerCandidate,
  IndexerFindResult,
  IndexerTarget,
  scopeKey,
  targetImdbId,
  targetTitle,
} from '@crn-flix/contracts';

import { LoadixApi } from './api';
import { mapHost, mapLanguage, mapQuality } from './mapping';
import { LoadixLink, LoadixMediaDetail } from './schemas';

/** What Loadix remembers per media: enough to list links without searching again. */
const bookmarkStateSchema = z.object({
  mediaId: z.string().min(1),
  seasons: z.array(z.object({ id: z.string(), seasonNumber: z.number() })),
});

type BookmarkState = z.infer<typeof bookmarkStateSchema>;

type ShowTarget = Extract<IndexerTarget, { kind: 'show' }>;

export class LoadixIndexer implements Indexer {
  private static readonly logger = createLogger(LoadixIndexer.name);

  readonly name = 'loadix';

  private readonly siteHost: string;

  constructor(
    private readonly api: LoadixApi,
    siteHost: string,
  ) {
    this.siteHost = siteHost.replace(/\/+$/, '');
  }

  async find(
    target: IndexerTarget,
    _prefs: EnginePreferences,
    bookmark: IndexerBookmark | null,
  ): Promise<IndexerFindResult> {
    if (!targetImdbId(target)) {
      return { candidates: [], bookmark };
    }

    const remembered = bookmarkStateSchema.safeParse(bookmark?.state);
    const fromBookmark = remembered.success ? await this.findFromBookmark(remembered.data, target) : null;
    return fromBookmark ?? this.findFromSearch(target);
  }

  /** Null when the remembered media is gone or no longer matches: the search path takes over. */
  private async findFromBookmark(state: BookmarkState, target: IndexerTarget): Promise<IndexerFindResult | null> {
    try {
      const detail = await this.detailFromBookmark(state, target);
      return detail ? await this.collect(detail, target) : null;
    } catch (error) {
      if (axios.isAxiosError(error) && error.response?.status === 404) {
        LoadixIndexer.logger.warn(`Bookmarked Loadix media ${state.mediaId} is gone, searching again`);
        return null;
      }
      throw error;
    }
  }

  /** One detail fetch only when the intent reaches a season the bookmark does not know. */
  private async detailFromBookmark(state: BookmarkState, target: IndexerTarget): Promise<LoadixMediaDetail | null> {
    const knownSeasons = new Set(state.seasons.map((s) => s.seasonNumber));
    const needsRefresh = target.kind === 'show' && target.episodes.some((e) => !knownSeasons.has(e.season));
    if (!needsRefresh) {
      return {
        media: {
          id: state.mediaId,
          type: target.kind === 'movie' ? 'movie' : 'series',
          imdbId: targetImdbId(target),
          title: targetTitle(target),
        },
        seasons: state.seasons,
      };
    }

    const detail = await this.api.getMedia(state.mediaId);
    return detail.media.imdbId === targetImdbId(target) ? detail : null;
  }

  private async findFromSearch(target: IndexerTarget): Promise<IndexerFindResult> {
    const match = await this.findMedia(target);
    if (!match) {
      LoadixIndexer.logger.debug(`No Loadix match for "${targetTitle(target)}" (${targetImdbId(target)})`);
      return { candidates: [], bookmark: { pageUrl: null, searchUrl: this.searchUrl(target), state: null } };
    }
    return this.collect(match, target);
  }

  /** Unfiltered on purpose: the engine assesses every release against its preferences. */
  private async collect(detail: LoadixMediaDetail, target: IndexerTarget): Promise<IndexerFindResult> {
    const links =
      target.kind === 'movie' ? await this.findMovieLinks(detail) : await this.findShowLinks(detail, target);
    LoadixIndexer.logger.log(`Loadix "${detail.media.title}" (${detail.media.id}): ${links.length} usable link(s)`);

    const candidates = dedupeCandidates(
      links.map((link) => this.toCandidate(link, detail.media.id, target)).filter((c): c is IndexerCandidate => !!c),
    );
    const state: BookmarkState = { mediaId: detail.media.id, seasons: detail.seasons };
    return {
      candidates,
      bookmark: { pageUrl: this.pageUrl(detail.media.id), searchUrl: this.searchUrl(target), state },
    };
  }

  private pageUrl(mediaId: string): string {
    return `${this.siteHost}/media/${mediaId}`;
  }

  /**
   * The media page pre-filtered on one release (Loadix reads these from the URL): the admin
   * lands on it, lightest first. No episode filter exists; the season narrows an episode.
   */
  private releaseUrl(mediaId: string, link: LoadixLink, scope: CandidateScope): string {
    const params = new URLSearchParams({ provider: link.provider, quality: link.quality, language: link.language });
    if (scope.kind === 'season' || scope.kind === 'episode') {
      params.set('season', String(scope.season));
    }
    params.set('sort', 'size_asc');
    return `${this.pageUrl(mediaId)}?${params}`;
  }

  private searchUrl(target: IndexerTarget): string {
    return `${this.siteHost}/search?${new URLSearchParams({ q: targetImdbId(target) })}`;
  }

  /**
   * Loadix searches by imdb id, but fuzzily: only a hit carrying that very id is ours. A
   * show needs the detail for its season ids; a movie's hit already says all we need.
   */
  private async findMedia(target: IndexerTarget): Promise<LoadixMediaDetail | null> {
    const imdbId = targetImdbId(target);
    const hit = (await this.api.search(imdbId)).find((h) => h.imdbId === imdbId);
    if (!hit) {
      return null;
    }
    if (target.kind === 'movie') {
      return { media: { id: hit.id, type: hit.type, imdbId, title: hit.title }, seasons: [] };
    }
    return this.api.getMedia(hit.id);
  }

  private async findMovieLinks(detail: LoadixMediaDetail): Promise<LoadixLink[]> {
    const links = await this.api.listLinks(detail.media.id, { seasonId: undefined });
    return links.filter(isUsableLink);
  }

  /**
   * One listing per intent season plus one unscoped listing (season & series packs
   * are not attached to a seasonId), deduplicated by link id.
   */
  private async findShowLinks(detail: LoadixMediaDetail, target: ShowTarget): Promise<LoadixLink[]> {
    const intentSeasons = new Set(target.episodes.map((e) => e.season));
    const seasonIds = detail.seasons.filter((s) => intentSeasons.has(s.seasonNumber)).map((s) => s.id);

    const linksById = new Map<string, LoadixLink>();
    for (const seasonId of [undefined, ...seasonIds]) {
      const links = await this.api.listLinks(detail.media.id, { seasonId });
      for (const link of links) {
        linksById.set(link.id, link);
      }
    }

    return [...linksById.values()].filter(
      (link) => isUsableLink(link) && (link.seasonNumber === null || intentSeasons.has(link.seasonNumber)),
    );
  }

  /**
   * Loadix has no per-link URL: every candidate points at the media page filtered on its
   * release, and the fetchr-grab handshake works off that page. Scope comes from the link's
   * own season/episode fields, more reliable than its free-form `scope` label.
   */
  private toCandidate(link: LoadixLink, mediaId: string, target: IndexerTarget): IndexerCandidate | null {
    const scope = linkScope(link, target);
    if (!scope) {
      return null;
    }
    const sizeBytes = link.sizeBytes ? Number(link.sizeBytes) : NaN;

    return {
      indexerName: this.name,
      url: this.releaseUrl(mediaId, link, scope),
      scope,
      quality: mapQuality(link.quality),
      language: mapLanguage(link.language),
      host: mapHost(link.provider),
      sizeBytes: Number.isFinite(sizeBytes) ? sizeBytes : null,
    };
  }
}

function linkScope(link: LoadixLink, target: IndexerTarget): CandidateScope | null {
  if (target.kind === 'movie') {
    return { kind: 'movie' };
  }
  if (link.seasonNumber !== null && link.episodeNumber !== null) {
    return { kind: 'episode', season: link.seasonNumber, episode: link.episodeNumber };
  }
  if (link.seasonNumber !== null) {
    return { kind: 'season', season: link.seasonNumber };
  }
  return { kind: 'series' };
}

function isUsableLink(link: LoadixLink): boolean {
  return link.status === 'validated' && link.linkType === 'ddl_url';
}

/** Unknown sizes sort last: a known light release always beats a blind one. */
function isLighter(candidate: IndexerCandidate, incumbent: IndexerCandidate): boolean {
  return candidate.sizeBytes !== null && (incumbent.sizeBytes === null || candidate.sizeBytes < incumbent.sizeBytes);
}

/**
 * Collapse candidates that are indistinguishable for the planner, keeping the lightest
 * release (and its filtered URL) so a Blu-Ray pack never shadows a WEB one.
 */
function dedupeCandidates(candidates: IndexerCandidate[]): IndexerCandidate[] {
  const byKey = new Map<string, IndexerCandidate>();
  for (const candidate of candidates) {
    const key = [scopeKey(candidate.scope), candidate.quality, candidate.language, candidate.host].join('|');
    const incumbent = byKey.get(key);
    if (!incumbent || isLighter(candidate, incumbent)) {
      byKey.set(key, candidate);
    }
  }
  return [...byKey.values()];
}
