import { KeepRefusedError } from '@crn-flix/contracts';

import { RequestStatus } from '@/services/database/requests';
import { describeKeepError, KeepService, onlyKeeps } from '@/services/library/keep';

function build(keep = jest.fn().mockResolvedValue(undefined)) {
  const account = { userRef: 'u1', credentials: {} };
  const recyclable = { unmark: jest.fn().mockResolvedValue(undefined) };
  const service = new KeepService(
    { getByAdminDiscordId: (id: string) => Promise.resolve(id === 'admin' ? { id: 'u1' } : null) } as never,
    { list: () => Promise.resolve([{ user: { id: 'u1' }, account }]) } as never,
    { name: 'test', keep } as never,
    recyclable as never,
    { track: (_integration, _operation, run) => run() },
  );
  return { service, keep, recyclable, account };
}

describe('KeepService', () => {
  it('adds the title to the acting admin’s list and takes the mark off at once', async () => {
    const { service, keep, recyclable, account } = build();

    await service.keep('admin', 'tt1', 'series');

    expect(keep).toHaveBeenCalledWith(account, { imdbId: 'tt1', kind: 'show' });
    expect(recyclable.unmark).toHaveBeenCalledWith('tt1');
  });

  it('leaves the mark when the catalog refuses, and for an admin without a linked account', async () => {
    const { service, recyclable } = build(jest.fn().mockRejectedValue(new KeepRefusedError('full')));

    await expect(service.keep('admin', 'tt1', 'movies')).rejects.toThrow(KeepRefusedError);
    await expect(service.keep('someone', 'tt1', 'movies')).rejects.toThrow('aucun compte Trakt');
    expect(recyclable.unmark).not.toHaveBeenCalled();
    expect(describeKeepError(new KeepRefusedError('full'))).toContain('pleines');
  });
});

describe('onlyKeeps', () => {
  const request = (status: RequestStatus, reasons: string[]) =>
    ({ status, userRequests: [{ userId: 'u1', reasons }] }) as never;

  it('is true only for a title already there that the user merely keeps', () => {
    expect(onlyKeeps(request(RequestStatus.Fulfilled, ['LISTED']), 'u1')).toBe(true);
    expect(onlyKeeps(request(RequestStatus.Fulfilled, ['LISTED', 'WATCHLISTED']), 'u1')).toBe(false);
    expect(onlyKeeps(request(RequestStatus.Missing, ['LISTED']), 'u1')).toBe(false);
    expect(onlyKeeps(request(RequestStatus.Fulfilled, ['WATCHLISTED']), 'u1')).toBe(false);
  });
});
