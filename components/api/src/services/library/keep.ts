import { Catalog, KeepRefusal, KeepRefusedError, LibrarySection, RequestReason } from '@crn-flix/contracts';

import { CatalogAccountsService } from '@/services/catalog/accounts';
import { RecyclableTitlesRepository } from '@/services/database/recyclable';
import { RequestEntity, RequestStatus } from '@/services/database/requests';
import { UsersRepository } from '@/services/database/users';
import { IntegrationTracker } from '@/services/integrations/monitor';

const REFUSALS: Record<KeepRefusal, string> = {
  'no-list': 'aucune liste dont le nom commence par « crn-flix » sur le compte Trakt',
  full: 'les listes « crn-flix… » sont pleines : en créer une autre (« crn-flix 2 » par exemple)',
  'unknown-title': 'Trakt ne connaît pas ce titre',
};

/** Why a title could not be kept, readable by the admin. */
export const describeKeepError = (error: unknown): string =>
  error instanceof KeepRefusedError ? REFUSALS[error.reason] : error instanceof Error ? error.message : String(error);

/** Keeping a title that is already there is no request: nobody waits for the news that it is available. */
export function onlyKeeps(request: Pick<RequestEntity, 'status' | 'userRequests'>, userId: string): boolean {
  const reasons = request.userRequests?.find((user) => user.userId === userId)?.reasons ?? [];
  return (
    request.status === RequestStatus.Fulfilled &&
    reasons.length > 0 &&
    reasons.every((reason) => reason === String(RequestReason.Listed))
  );
}

/** Puts a title on the acting admin's own keep list; the next catalog sync records why it is wanted. */
export class KeepService {
  constructor(
    private readonly users: UsersRepository,
    private readonly accounts: CatalogAccountsService,
    private readonly catalog: Catalog,
    private readonly recyclable: RecyclableTitlesRepository,
    private readonly integrations: IntegrationTracker,
  ) {}

  async keep(adminDiscordId: string, imdbId: string, section: LibrarySection): Promise<void> {
    const admin = await this.users.getByAdminDiscordId(adminDiscordId);
    const linked = admin && (await this.accounts.list()).find(({ user }) => user.id === admin.id);
    if (!linked) {
      throw new Error('aucun compte Trakt relié à cet admin');
    }
    await this.integrations.track(this.catalog.name, 'keep', () =>
      this.catalog.keep(linked.account, { imdbId, kind: section === 'series' ? 'show' : 'movie' }),
    );
    await this.recyclable.unmark(imdbId);
  }
}
