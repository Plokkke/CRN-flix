import { Logger } from '@nestjs/common';
import { Pool } from 'pg';

export type RecyclableTitle = {
  imdbId: string;
  since: Date;
  /** A subscriber was once told it was available: they let go of it, it is not only old stock. */
  onceRequested: boolean;
};

/** SQL: whether any user still has a reason to want the title (one episode is enough for a show). */
const wanted = (imdbId: string): string => `EXISTS (
  SELECT 1 FROM request_users ru JOIN medias m ON m.id = ru.request_media_id WHERE m.imdb_id = ${imdbId})`;

/** The titles of the store nobody wants anymore. A mark only: nothing is ever deleted from here. */
export class RecyclableTitlesRepository {
  private static readonly logger = new Logger(RecyclableTitlesRepository.name);

  constructor(private readonly pool: Pool) {}

  /** Marks what nobody wants, unmarks what is wanted again or left the store; a kept mark keeps its date. */
  async refresh(): Promise<void> {
    const unmarked = await this.pool.query(
      `DELETE FROM recyclable_titles r
       WHERE ${wanted('r.imdb_id')} OR NOT EXISTS (SELECT 1 FROM library_titles l WHERE l.imdb_id = r.imdb_id)`,
    );
    const marked = await this.pool.query(
      `INSERT INTO recyclable_titles (imdb_id)
       SELECT DISTINCT l.imdb_id FROM library_titles l WHERE NOT ${wanted('l.imdb_id')}
       ON CONFLICT (imdb_id) DO NOTHING`,
    );
    if (marked.rowCount || unmarked.rowCount) {
      RecyclableTitlesRepository.logger.log(
        `Recyclable titles: ${marked.rowCount ?? 0} marked, ${unmarked.rowCount ?? 0} unmarked`,
      );
    }
  }

  /** Someone just kept the title: no need to wait for the next refresh. */
  async unmark(imdbId: string): Promise<void> {
    await this.pool.query(`DELETE FROM recyclable_titles WHERE imdb_id = $1`, [imdbId]);
  }

  async list(): Promise<RecyclableTitle[]> {
    const { rows } = await this.pool.query<{ imdb_id: string; since: Date; once_requested: boolean }>(
      `SELECT r.imdb_id, r.since, EXISTS (
         SELECT 1 FROM user_notifications n JOIN medias m ON m.id = n.media_id
         WHERE m.imdb_id = r.imdb_id AND n.status = 'fulfilled') AS once_requested
       FROM recyclable_titles r`,
    );
    return rows.map((row) => ({ imdbId: row.imdb_id, since: row.since, onceRequested: row.once_requested }));
  }
}
