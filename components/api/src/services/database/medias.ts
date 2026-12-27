import { Logger } from '@nestjs/common';
import { Pool } from 'pg';

import { IndexerMedia, MediaTitles, MediaType } from '@crn-flix/contracts';

export { MediaType };

/** The catalog slug and the poster are engine metadata (links, artwork), not part of the indexer contract. */
export type MediaInfos = IndexerMedia & { traktSlug?: string | null; posterUrl?: string | null };

export type MediaEntity = MediaInfos & {
  id: string;
  traktSlug: string | null;
  posterUrl: string | null;
  createdAt: Date;
  updatedAt: Date;
};

type MediaRecord = {
  id: string;
  imdb_id: string;
  type: MediaType;
  title: string;
  original_title: string | null;
  french_title: string | null;
  original_language: string | null;
  year: number | null;
  season_number: number | null;
  episode_number: number | null;
  runtime_minutes: number | null;
  trakt_slug: string | null;
  poster_url: string | null;
  created_at: Date;
  updated_at: Date;
};

function fromMediaRecord(record: MediaRecord): MediaEntity {
  return {
    id: record.id,
    imdbId: record.imdb_id,
    type: record.type,
    title: record.title,
    originalTitle: record.original_title,
    frenchTitle: record.french_title,
    originalLanguage: record.original_language,
    year: record.year,
    seasonNumber: record.season_number,
    episodeNumber: record.episode_number,
    runtimeMinutes: record.runtime_minutes,
    traktSlug: record.trakt_slug,
    posterUrl: record.poster_url,
    createdAt: record.created_at,
    updatedAt: record.updated_at,
  };
}

/** What subscribers and admins read: the French title when known, the English one otherwise. */
export function displayTitle(media: Pick<MediaTitles, 'title' | 'frenchTitle'>): string {
  return media.frenchTitle ?? media.title;
}

/** Titles and artwork from the metadata source; null fields leave the stored value untouched. */
export type MediaTitlesPatch = { [K in Exclude<keyof MediaTitles, 'year'> | 'posterUrl']?: string | null };

export function isSameMedia(a: MediaInfos, b: MediaInfos): boolean {
  return (
    a.imdbId === b.imdbId &&
    a.type === b.type &&
    a.seasonNumber === b.seasonNumber &&
    a.episodeNumber === b.episodeNumber
  );
}

export class MediasRepository {
  static readonly logger = new Logger(MediasRepository.name);

  constructor(private readonly pool: Pool) {}

  async list(): Promise<MediaEntity[]> {
    const query = `
      SELECT *
      FROM medias
      ORDER BY created_at DESC
    `;
    const { rows } = await this.pool.query<MediaRecord>(query);
    return rows.map(fromMediaRecord);
  }

  async get(id: string): Promise<MediaEntity | null> {
    const query = `
      SELECT *
      FROM medias
      WHERE id = $1
    `;
    const { rows } = await this.pool.query<MediaRecord>(query, [id]);
    return rows.length > 0 ? fromMediaRecord(rows[0]) : null;
  }

  async findByInfos(infos: MediaInfos): Promise<MediaEntity | null> {
    const query = `
      SELECT *
      FROM medias
      WHERE imdb_id = $1
      AND type = $2
      AND (season_number IS NULL AND $3::integer IS NULL OR season_number = $3)
      AND (episode_number IS NULL AND $4::integer IS NULL OR episode_number = $4)
    `;
    const { rows } = await this.pool.query<MediaRecord>(query, [infos.imdbId, infos.seasonNumber, infos.episodeNumber]);
    return rows.length > 0 ? fromMediaRecord(rows[0]) : null;
  }

  async upsert(infos: MediaInfos): Promise<MediaEntity> {
    const query = `
      INSERT INTO medias (imdb_id, type, title, original_title, year, season_number, episode_number, runtime_minutes, trakt_slug, french_title, original_language, poster_url)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
      ON CONFLICT (imdb_id, COALESCE(season_number, -1), COALESCE(episode_number, -1))
      DO UPDATE SET
        title = $3,
        original_title = COALESCE($4, medias.original_title),
        year = $5,
        runtime_minutes = COALESCE($8, medias.runtime_minutes),
        trakt_slug = COALESCE($9, medias.trakt_slug),
        french_title = COALESCE($10, medias.french_title),
        original_language = COALESCE($11, medias.original_language),
        poster_url = COALESCE($12, medias.poster_url)
      RETURNING *
    `;
    const { rows } = await this.pool.query<MediaRecord>(query, [
      infos.imdbId,
      infos.type,
      infos.title,
      infos.originalTitle,
      infos.year,
      infos.seasonNumber,
      infos.episodeNumber,
      infos.runtimeMinutes,
      infos.traktSlug ?? null,
      infos.frenchTitle,
      infos.originalLanguage,
      infos.posterUrl ?? null,
    ]);

    if (rows.length) {
      return fromMediaRecord(rows[0]);
    }

    return (await this.findByInfos(infos))!;
  }

  /** Every row of the title (all episodes of a show share the imdb id) gets the resolved names. */
  async updateTitles(imdbId: string, titles: MediaTitlesPatch): Promise<void> {
    await this.pool.query(
      `UPDATE medias
       SET title = COALESCE($2, title),
           original_title = COALESCE($3, original_title),
           french_title = COALESCE($4, french_title),
           original_language = COALESCE($5, original_language),
           poster_url = COALESCE($6, poster_url)
       WHERE imdb_id = $1`,
      [imdbId, titles.title, titles.originalTitle, titles.frenchTitle, titles.originalLanguage, titles.posterUrl],
    );
  }

  /** The first row of an imdb id (the movie, or a show's first episode). */
  async firstOf(imdbId: string): Promise<MediaEntity | null> {
    const { rows } = await this.pool.query<MediaRecord>(
      `SELECT * FROM medias WHERE imdb_id = $1 ORDER BY season_number NULLS FIRST, episode_number NULLS FIRST LIMIT 1`,
      [imdbId],
    );
    return rows[0] ? fromMediaRecord(rows[0]) : null;
  }

  /** The titles of an imdb id (the same on every row of a show), null when no row carries it. */
  async titlesOf(imdbId: string): Promise<MediaTitles | null> {
    const media = await this.firstOf(imdbId);
    return media
      ? {
          title: media.title,
          originalTitle: media.originalTitle,
          frenchTitle: media.frenchTitle,
          originalLanguage: media.originalLanguage,
          year: media.year,
        }
      : null;
  }

  /** The display title of each known imdb id, in one query. */
  async displayTitlesOf(imdbIds: string[]): Promise<Map<string, string>> {
    const { rows } = await this.pool.query<{ imdb_id: string; title: string; french_title: string | null }>(
      `SELECT DISTINCT ON (imdb_id) imdb_id, title, french_title FROM medias WHERE imdb_id = ANY($1) ORDER BY imdb_id`,
      [imdbIds],
    );
    return new Map(rows.map((row) => [row.imdb_id, displayTitle({ title: row.title, frenchTitle: row.french_title })]));
  }

  /** The catalog's slug of each title that has one, for a link to its page. */
  async traktSlugsOf(imdbIds: string[]): Promise<Map<string, string>> {
    const { rows } = await this.pool.query<{ imdb_id: string; trakt_slug: string }>(
      `SELECT DISTINCT ON (imdb_id) imdb_id, trakt_slug FROM medias
       WHERE imdb_id = ANY($1) AND trakt_slug IS NOT NULL ORDER BY imdb_id`,
      [imdbIds],
    );
    return new Map(rows.map((row) => [row.imdb_id, row.trakt_slug]));
  }

  async listImdbIdsWithoutFrenchTitle(limit: number): Promise<string[]> {
    const { rows } = await this.pool.query<{ imdb_id: string }>(
      `SELECT DISTINCT imdb_id FROM medias
       WHERE (french_title IS NULL OR poster_url IS NULL) AND imdb_id <> ''
       LIMIT $1`,
      [limit],
    );
    return rows.map((row) => row.imdb_id);
  }

  async updateImdbId(mediaId: string, imdbId: string): Promise<void> {
    await this.pool.query(`UPDATE medias SET imdb_id = $2, updated_at = NOW() WHERE id = $1`, [mediaId, imdbId]);
  }
}
