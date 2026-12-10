import { AiVideoInputService } from './ai-video-input.service';

describe('AiVideoInputService.presignInput minor istisnasi', () => {
  const setup = () => {
    const storage = { presignPut: jest.fn().mockResolvedValue('https://put') };
    return { storage, service: new AiVideoInputService(storage as any, {} as any) };
  };

  it('minor gorsel/video yukleyemez, adres uretilmez', async () => {
    const { storage, service } = setup();
    for (const type of ['image/png', 'video/mp4']) {
      await expect(service.presignInput('u1', type, 1000, true)).rejects.toMatchObject({
        response: { error: 'AI_VIDEO_MINOR_INPUT' },
      });
    }
    expect(storage.presignPut).not.toHaveBeenCalled();
  });

  it('minor ses yukleyebilir; yetiskin gorsel yukleyebilir', async () => {
    const { service } = setup();
    await expect(service.presignInput('u1', 'audio/mpeg', 1000, true)).resolves.toHaveProperty(
      'uploadUrl',
    );
    await expect(service.presignInput('u1', 'image/png', 1000)).resolves.toHaveProperty(
      'uploadUrl',
    );
  });
});
