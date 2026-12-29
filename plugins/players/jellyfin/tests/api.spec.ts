import { createServer, Server } from 'node:http';
import { AddressInfo } from 'node:net';

import { JellyfinMediaService, JellyfinPlayer } from '../src';

const ITEMS = [
  { Id: 'series-1', Name: 'Des vivants', Type: 'Series', ProviderIds: { Imdb: 'tt35363719' } },
  {
    Id: 'ep-1',
    Name: 'Les jours d’après',
    Type: 'Episode',
    SeriesId: 'series-1',
    SeriesName: 'Des vivants',
    ParentIndexNumber: 1,
    IndexNumber: 1,
    ProviderIds: { Tvdb: '1' },
  },
  { Id: 'box-1', Name: 'Dune - Saga', Type: 'BoxSet', ProviderIds: { Imdb: 'tt-box' } },
];

/** Answers like Jellyfin: `hasImdbId` looks at the imdb id of the item itself. */
function serveItems(): Server {
  return createServer((request, response) => {
    const { searchParams } = new URL(request.url ?? '/', 'http://localhost');
    const items = searchParams.has('hasImdbId') ? ITEMS.filter((item) => 'Imdb' in item.ProviderIds) : ITEMS;
    response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify({ Items: items }));
  });
}

describe('JellyfinMediaService.listAssets', () => {
  let server: Server;
  let jellyfin: JellyfinMediaService;

  beforeAll(async () => {
    server = serveItems();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    jellyfin = await JellyfinMediaService.create({ url: `http://127.0.0.1:${port}`, token: 'token' });
  });

  afterAll(() => new Promise((resolve) => server.close(resolve)));

  it('leaves box sets out', async () => {
    expect((await jellyfin.listAssets()).map((item) => item.Id)).toEqual(['series-1', 'ep-1']);
  });

  it('makes an episode without an imdb id of its own available under its series', async () => {
    expect(await new JellyfinPlayer(jellyfin).listAvailable()).toMatchObject([
      { imdbId: 'tt35363719', title: 'Des vivants', seasonNumber: 1, episodeNumber: 1 },
    ]);
  });
});
