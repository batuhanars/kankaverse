import {
  AI_VIDEO_MODEL_TABLE,
  apiIdOf,
  buildPikaBody,
  findModelSpec,
  hasRequiredVisual,
  needsVoiceConsent,
} from './ai-video.models';

describe('Wan 3.0 sureleri', () => {
  it('5-30 sn tek tek; 30 sn govdesi duration: 30 uretir', () => {
    const spec = findModelSpec('wan-3.0')!;
    expect(spec.durations).toHaveLength(26);
    expect(spec.durations[0]).toBe(5);
    expect(spec.durations).toContain(7);
    expect(spec.durations.at(-1)).toBe(30);
    expect(buildPikaBody(spec, { prompt: 'x', resolution: '720p', durationS: 30 })).toMatchObject({
      duration: 30,
    });
  });
});

describe('2026-11-22 sesli modeller ve referans sinirlari', () => {
  it('Wan 3.0 referans sinirlari saglayicinin ust siniri: 10 gorsel, 5 video, 5 ses', () => {
    expect(findModelSpec('wan-3.0')!.references!.max).toEqual({ image: 10, video: 5, audio: 5 });
  });

  it('yeni modellerin govdesi Pika alan adlariyla kurulur', () => {
    const seed = findModelSpec('seedance-2.5')!;
    expect(
      buildPikaBody(seed, { prompt: 'x', resolution: '720p', durationS: 10, aspectRatio: '21:9' }),
    ).toEqual({ prompt: 'x', resolution: '720p', duration: 10, ratio: '21:9', watermark: false });
    const kling = findModelSpec('kling-4.0')!;
    expect(
      buildPikaBody(kling, { prompt: 'x', resolution: '720p', durationS: 5, image: 'https://i' }),
    ).toEqual({ prompt: 'x', resolution: '720p', duration: 5, image_url: 'https://i' });
    expect(findModelSpec('veo-3.1-fast')!.supportsImage).toBe(false);
  });
});

describe('2026-11-22 Pika H3 Flex', () => {
  const h3 = findModelSpec('pika-h3-flex')!;

  it('metinden ve ilk kareden govde Pika alan adlariyla kurulur', () => {
    expect(
      buildPikaBody(h3, { prompt: 'x', resolution: '768p', durationS: 5, aspectRatio: '9:16' }),
    ).toEqual({ prompt: 'x', resolution: '768p', duration: 5, aspect_ratio: '9:16' });
    expect(
      buildPikaBody(h3, { prompt: 'x', resolution: '480p', durationS: 5, image: 'https://i' }),
    ).toEqual({ prompt: 'x', resolution: '480p', duration: 5, image: 'https://i' });
  });

  it('referanslar sirali tek references listesine girer (gorsel, video, ses)', () => {
    const body = buildPikaBody(h3, {
      prompt: 'Image 1 Video 1',
      resolution: '768p',
      durationS: 8,
      referenceUrls: {
        image: ['https://a', 'https://b'],
        video: ['https://v'],
        audio: ['https://s'],
      },
    });
    expect(body).toEqual({
      prompt: 'Image 1 Video 1',
      references: [
        { type: 'image', url: 'https://a' },
        { type: 'image', url: 'https://b' },
        { type: 'video', url: 'https://v' },
        { type: 'audio', url: 'https://s' },
      ],
      resolution: '768p',
      duration: 8,
    });
  });

  it('yalniz ses referansi kabul edilmez; diger modellerde kural yok', () => {
    expect(hasRequiredVisual(h3.references!, ['audio'])).toBe(false);
    expect(hasRequiredVisual(h3.references!, ['audio', 'video'])).toBe(true);
    expect(hasRequiredVisual(findModelSpec('wan-3.0')!.references!, ['audio'])).toBe(true);
  });
  it('2026-11-28: ses referansinda beyan alani yalniz kullanici onayi ve ses varken gider', () => {
    const urls = { image: ['https://a'], video: [], audio: ['https://s'] };
    const base = { prompt: 'x', resolution: '480p', durationS: 5 };
    expect(buildPikaBody(h3, { ...base, referenceUrls: urls, voiceConsent: true })).toMatchObject({
      voice_consent_attested: true,
    });
    expect(buildPikaBody(h3, { ...base, referenceUrls: urls })).not.toHaveProperty(
      'voice_consent_attested',
    );
    expect(
      buildPikaBody(h3, {
        ...base,
        referenceUrls: { image: ['https://a'], video: [], audio: [] },
        voiceConsent: true,
      }),
    ).not.toHaveProperty('voice_consent_attested');
    // Wan sesi kabul ediyor ama beyan alani yok (semasi additionalProperties: false olabilir).
    const wan = findModelSpec('wan-3.0')!;
    expect(
      buildPikaBody(wan, { ...base, referenceUrls: urls, voiceConsent: true }),
    ).not.toHaveProperty('voice_consent_attested');
    expect(needsVoiceConsent(h3, ['image', 'audio'])).toBe(true);
    expect(needsVoiceConsent(h3, ['image'])).toBe(false);
    expect(needsVoiceConsent(wan, ['image', 'audio'])).toBe(false);
  });
});

describe('2026-12-08 HappyWan ve HappyWan Prime', () => {
  it('metin, ilk kare ve referans govdesi teklif ucuyla sinanan alan adlarini kullanir', () => {
    const hw = findModelSpec('happywan')!;
    expect(
      buildPikaBody(hw, { prompt: 'x', resolution: '720p', durationS: 45, aspectRatio: '21:9' }),
    ).toEqual({ prompt: 'x', resolution: '720p', duration: 45, ratio: '21:9', watermark: false });
    expect(
      buildPikaBody(hw, { prompt: 'x', resolution: '480p', durationS: 5, image: 'https://i' }),
    ).toEqual({
      prompt: 'x',
      resolution: '480p',
      duration: 5,
      first_frame_url: 'https://i',
      watermark: false,
    });
    expect(apiIdOf(hw, 'reference')).toBe('alibaba/happywan/reference-to-video');
    expect(
      buildPikaBody(hw, {
        prompt: 'Image 1 Video 1',
        resolution: '720p',
        durationS: 5,
        referenceUrls: { image: ['https://a'], video: ['https://v'], audio: [] },
      }),
    ).toEqual({
      prompt: 'Image 1 Video 1',
      resolution: '720p',
      duration: 5,
      reference_image_urls: ['https://a'],
      reference_video_urls: ['https://v'],
      watermark: false,
    });
  });

  it('Prime ayni kurallarla kendi api yoluna gider', () => {
    const prime = findModelSpec('happywan-prime')!;
    expect(prime.label).toBe('HappyWan Prime');
    expect(apiIdOf(prime, 'text')).toBe('alibaba/happywan-prime/text-to-video');
    expect(prime.references!.max).toEqual({ image: 30, video: 10, audio: 10 });
    expect(findModelSpec('happyhorse-1.1')).toBeUndefined();
  });
});

describe('2026-12-12 Seedance 30 sn, MAGI-2, MiniMax H3', () => {
  it('Seedance 2.5 sureleri 5-30 sn', () => {
    const seed = findModelSpec('seedance-2.5')!;
    expect(seed.durations[0]).toBe(5);
    expect(seed.durations.at(-1)).toBe(30);
  });

  it('MAGI-2 govdeleri teklif ucunda sinanan alanlarla kurulur', () => {
    const magi = findModelSpec('magi-2')!;
    expect(apiIdOf(magi, 'text')).toBe('sand-ai/magi-2/text-to-video');
    expect(
      buildPikaBody(magi, {
        resolution: '1080p',
        durationS: 10,
        image: 'https://i',
        aspectRatio: '9:16',
      }),
    ).toEqual({ resolution: '1080p', duration: 10, ratio: '9:16', image_url: 'https://i' });
    expect(
      buildPikaBody(magi, {
        prompt: 'Image 1',
        resolution: '1080p',
        durationS: 30,
        referenceUrls: { image: ['https://a'], video: [], audio: ['https://b'] },
      }),
    ).toEqual({
      prompt: 'Image 1',
      resolution: '1080p',
      duration: 30,
      image_urls: ['https://a'],
      audio_urls: ['https://b'],
    });
  });

  it('MiniMax H3 buyuk harf cozunurluk ve ilk kare alaniyla kurulur', () => {
    const h3 = findModelSpec('minimax-h3')!;
    expect(apiIdOf(h3, 'reference')).toBe('minimax/h3/reference-to-video');
    expect(
      buildPikaBody(h3, { prompt: 'x', resolution: '768P', durationS: 15, image: 'https://i' }),
    ).toEqual({
      prompt: 'x',
      resolution: '768P',
      duration: 15,
      first_frame_image: 'https://i',
      aigc_watermark: false,
    });
    expect(h3.references!.requiresVisual).toBeUndefined();
  });
});

describe('2026-12-12 Wan 3.0 Prime', () => {
  it('Wan 3.0 ile ayni alanlar, kendi api yolu', () => {
    const wan = findModelSpec('wan-3.0')!;
    const prime = findModelSpec('wan-3.0-prime')!;
    expect(apiIdOf(prime, 'reference')).toBe('alibaba/wan3.0-video-prime/omni-video');
    expect({ ...prime, key: wan.key, label: wan.label, apiBase: wan.apiBase }).toEqual(wan);
  });
});

describe('2026-12-12 liste sirasi', () => {
  it('MAGI-2 ve MiniMax H3 Seedance in hemen altinda', () => {
    const keys = AI_VIDEO_MODEL_TABLE.map((m) => m.key);
    const i = keys.indexOf('seedance-2.5');
    expect(keys.slice(i, i + 3)).toEqual(['seedance-2.5', 'magi-2', 'minimax-h3']);
  });
});

describe('2026-12-30 Seedance 2.6, Muse Video 2, Kling 4.5', () => {
  const refs = { image: ['https://a'], video: [], audio: [] };

  it('Seedance 2.6: 2.5 ile ayni kurallar, 720p/1080p', () => {
    const s26 = findModelSpec('seedance-2.6')!;
    const s25 = findModelSpec('seedance-2.5')!;
    expect(s26.resolutions).toEqual(['720p', '1080p']);
    expect(s25.resolutions).toEqual(['480p', '720p']);
    expect(s26.references).toEqual(s25.references);
    expect(apiIdOf(s26, 'reference')).toBe('bytedance/seedance-2.6/reference-to-video');
  });

  it('Muse Video 2: gorsel ve ses referansi, video yok', () => {
    const muse = findModelSpec('muse-video-2')!;
    expect(muse.references!.max).toEqual({ image: 20, video: 0, audio: 5 });
    expect(apiIdOf(muse, 'text')).toBe('meta/muse-video-2.0/text-to-video');
    expect(
      buildPikaBody(muse, {
        prompt: '@Image1 @Audio1',
        resolution: '720p',
        durationS: 30,
        aspectRatio: '21:9',
        referenceUrls: { ...refs, audio: ['https://s'] },
      }),
    ).toEqual({
      prompt: '@Image1 @Audio1',
      resolution: '720p',
      duration: 30,
      aspect_ratio: '21:9',
      image_urls: ['https://a'],
      audio_urls: ['https://s'],
    });
  });

  it('Kling 4.5: referans kendi ucuna, 480p ve en cok 44 sn', () => {
    const kling = findModelSpec('kling-4.5')!;
    expect(kling.durations.at(-1)).toBe(45);
    expect(kling.references!.durations!.at(-1)).toBe(44);
    expect(kling.references!.resolutions).toEqual(['480p']);
    expect(apiIdOf(kling, 'image')).toBe('kling/kling-4.5-preview/image-to-video');
    expect(apiIdOf(kling, 'reference')).toBe('kling/kling-4.5-preview/reference-to-video-pika');
    expect(buildPikaBody(kling, { resolution: '1080p', durationS: 5, image: 'https://i' })).toEqual(
      { resolution: '1080p', duration: 5, image_url: 'https://i' },
    );
  });
});
