import { BadRequestException } from '@nestjs/common';
import { DiscordImportService } from './discord-import.service';

// fetchTemplate'in yeniden deneme davranışı: Discord, Cloudflare Worker'ın paylaşılan
// IP'lerine sık sık 429 döner (2026-12-03). Geçici hatalar tekrar denenmeli, kalıcılar denenmemeli.
describe('DiscordImportService.fetchTemplate (yeniden deneme)', () => {
  const okBody = { name: 'Gaming', serialized_source_guild: { roles: [], channels: [] } };
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

  let service: DiscordImportService;
  let fetchMock: jest.SpyInstance;

  beforeEach(() => {
    service = new DiscordImportService({} as never, {} as never);
    fetchMock = jest.spyOn(global, 'fetch');
    jest.spyOn(service['logger'], 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  const fetchTemplate = (code = 'yJApBvtGaA7b') =>
    (service as unknown as { fetchTemplate: (c: string) => Promise<{ name: string }> }).fetchTemplate(code);

  it('429 sonrası tekrar dener ve başarılı yanıtı döner', async () => {
    fetchMock
      .mockResolvedValueOnce(json(429, { retry_after: 0.01 }))
      .mockResolvedValueOnce(json(200, okBody));
    await expect(fetchTemplate()).resolves.toMatchObject({ name: 'Gaming' });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('ağ hatası sonrası tekrar dener', async () => {
    fetchMock.mockRejectedValueOnce(new Error('ECONNRESET')).mockResolvedValueOnce(json(200, okBody));
    await expect(fetchTemplate()).resolves.toMatchObject({ name: 'Gaming' });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('404 kalıcıdır: tekrar denemez, TEMPLATE_NOT_FOUND', async () => {
    fetchMock.mockResolvedValue(json(404, { message: 'Unknown Guild Template' }));
    await expect(fetchTemplate()).rejects.toMatchObject({
      response: { error: 'TEMPLATE_NOT_FOUND' },
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('her deneme 429 ise 3 denemeden sonra TEMPLATE_FETCH_FAILED', async () => {
    fetchMock.mockImplementation(async () => json(429, { retry_after: 0.01 }));
    await expect(fetchTemplate()).rejects.toBeInstanceOf(BadRequestException);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  }, 10000);
});
