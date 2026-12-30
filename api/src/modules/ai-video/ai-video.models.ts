import type { AiInputKind } from './ai-video.constants';

/** C14b §1 — Pika model tablosu (tek kaynak). Gövde alan adları buradan gelir; servis model adına göre dallanmaz. */
/** C42: istek kipi. text/image = mevcut uçlar; reference = çoklu referans (omni) ucu. */
export type AiVideoMode = 'text' | 'image' | 'reference';

/** C42 §1.1: çoklu referans yeteneği (yoksa null). Sınırlar bizim tavanımız, sağlayıcınınkinden küçük. */
export interface AiVideoReferenceSpec {
  apiFunction: string;
  /**
   * 2026-11-22: gövde biçimi. `fields` (Wan, Seedance) = tür başına dizi alanı (`fields` alan adıdır);
   * `contents` (Kling 4.0) = istem + her referans tek `contents` dizisinde (`fields` içerik türüdür, ör. refer_image).
   * `list` (Pika H3 Flex) = istem ayrı, referanslar sıralı tek `references` dizisinde (`{ type, url }`, tür adı `fields`).
   */
  body?: 'fields' | 'contents' | 'list';
  /** 2026-11-22: en az bir görsel ya da video şart (H3 Flex yalnız sesi kabul etmez). */
  requiresVisual?: boolean;
  /**
   * 2026-11-28: ses referansında sağlayıcı "bu sesi kullanma hakkım var" beyanını şart koşuyor
   * (H3 Flex `voice_consent_attested`). Beyanı KULLANICI verir (formdaki onay kutusu), satıra an yazılır.
   */
  voiceConsentField?: string;
  fields: { image: string; video: string; audio: string };
  max: { image: number; video: number; audio: number };
  videoTotalMaxS: number;
  videoMaxS: number;
  audioMaxS: number;
  /** 2026-11-22: seslerin toplam süresi (Seedance 30 sn). */
  audioTotalMaxS: number;
  /** 2026-11-22: video/ses için en kısa süre (Seedance 2 sn; 0 = sınır yok). */
  minS: number;
  aspectRatios: string[];
  /** 2026-11-22: türe göre kabul edilen içerik türleri (verilmeyen tür = genel tablo; Seedance ses yalnız wav/mp3). */
  inputTypes?: Partial<Record<AiInputKind, string[]>>;
  /** 2026-11-22: istem etiketinin sağlayıcı yazımı; `{Kind}` = Image/Video/Audio, `{n}` = türü içindeki sıra. */
  tagFormat: string;
  /** 2026-11-22: referans kipinde izinli süreler (verilmezse modelin süreleri; Veo referansla yalnız 8 sn). */
  durations?: number[];
  /** 2026-12-30: referans kipinde izinli çözünürlükler (verilmezse modelinkiler; Kling 4.5 referansla yalnız 480p). */
  resolutions?: string[];
}

export interface AiVideoModelSpec {
  key: string;
  label: string;
  /** `api_id` = `${apiBase}/${text-to-video|image-to-video|references.apiFunction}` */
  apiBase: string;
  durations: number[];
  resolutions: string[];
  /** C14f: ölçü alanının gövdedeki adı ve yazı/görsel için kabul edilen değerler (görselde boş = alan yok). */
  aspectField: string;
  aspectRatios: { text: string[]; image: string[] };
  durationField: string;
  imageField: string;
  /** Görselden üretim ucu var mı (yoksa istemci görsel eklemez, sunucu image kipini reddeder). */
  supportsImage: boolean;
  /** Görselden üretimde de istem zorunlu mu (sağlayıcı istemsiz görseli reddediyorsa). */
  imagePromptRequired: boolean;
  /** Ses: none = sessiz, default = varsayılan açık, always = her zaman sesli. */
  audio: 'none' | 'default' | 'always';
  /** Her gövdeye eklenen sabit alanlar. */
  fixed: Record<string, unknown>;
  references: AiVideoReferenceSpec | null;
}

/** 2026-11-07: Wan 2-30, Kling 3-15 tam sayı kabul ediyor (teklif ucuyla sınandı); arayüz 5'ten başlar. */
const secondsRange = (from: number, to: number): number[] =>
  Array.from({ length: to - from + 1 }, (_, i) => from + i);

/**
 * 2026-12-08: Alibaba HappyWan ve Prime sürümü. OpenAPI dosyasında yoklar, katalogda (`/catalog/apis`) varlar;
 * alanlar teklif ucuyla sınandı: Wan 3.0 alan adları, 2-45 sn, sesli, istem görselden üretimde de zorunlu.
 * Referans: sağlayıcı 50 görsel, 10 video, 10 ses kabul ediyor; görsel 30'a indi, çünkü istek başına toplam
 * ek AI_REFERENCES_MAX (50). Video/ses süre sınırı katalogda yok:
 * 45 sn toplam (çıktı tavanı) varsayım, canlıda sınanacak. Teklif referans videoyu süreden bağımsız
 * en kötü durumla (45 sn girdi) fiyatlıyor.
 */
function happyWanSpec(key: string, label: string, apiBase: string): AiVideoModelSpec {
  const ratios = ['16:9', '9:16', '1:1', '4:3', '3:4', '21:9'];
  return {
    key,
    label,
    apiBase,
    durations: secondsRange(5, 45),
    resolutions: ['480p', '720p'],
    aspectField: 'ratio',
    aspectRatios: { text: ratios, image: ratios },
    durationField: 'duration',
    imageField: 'first_frame_url',
    supportsImage: true,
    imagePromptRequired: true,
    audio: 'default',
    fixed: { watermark: false },
    references: {
      apiFunction: 'reference-to-video',
      fields: {
        image: 'reference_image_urls',
        video: 'reference_video_urls',
        audio: 'reference_audio_urls',
      },
      max: { image: 30, video: 10, audio: 10 },
      videoTotalMaxS: 45,
      videoMaxS: 45,
      audioMaxS: 45,
      audioTotalMaxS: 45,
      minS: 0,
      aspectRatios: ratios,
      tagFormat: '{Kind} {n}',
    },
  };
}

/** Wan 3.0 ve Prime sürümü: alanlar ve sınırlar aynı (2026-12-12 Prime teklif ucuyla sınandı), yalnız fiyat farklı. */
function wan30Spec(key: string, label: string, apiBase: string): AiVideoModelSpec {
  return {
    key,
    label,
    apiBase,
    durations: secondsRange(5, 30),
    resolutions: ['480p', '720p'],
    aspectField: 'ratio',
    aspectRatios: {
      text: ['16:9', '9:16', '1:1', '4:3', '3:4'],
      image: ['16:9', '9:16', '1:1', '4:3', '3:4'],
    },
    durationField: 'duration',
    imageField: 'first_frame_url',
    supportsImage: true,
    imagePromptRequired: false,
    audio: 'default',
    fixed: { watermark: false },
    references: {
      apiFunction: 'omni-video',
      fields: {
        image: 'reference_image_urls',
        video: 'reference_video_urls',
        audio: 'reference_audio_urls',
      },
      // 2026-11-22: sağlayıcının üst sınırı (WanOmniVideoRequest maxItems 10/5/5), sahip isteği.
      max: { image: 10, video: 5, audio: 5 },
      videoTotalMaxS: 15,
      videoMaxS: 15,
      audioMaxS: 30,
      // Wan'da ses toplamı sınırı yok: tavan = adet × tekil süre.
      audioTotalMaxS: 5 * 30,
      minS: 0,
      aspectRatios: ['16:9', '9:16', '1:1', '4:3', '3:4'],
      tagFormat: '{Kind} {n}',
    },
  };
}

/**
 * Seedance 2.5 ve 2.6: alanlar ve referans sınırları aynı, çözünürlükler farklı. 2.6 OpenAPI dosyasında yok,
 * alanlar 2026-12-30'da teklif ucuyla sınandı. 4-30 sn (2026-12-12), arayüz 5'ten başlar.
 */
function seedanceSpec(
  key: string,
  label: string,
  apiBase: string,
  resolutions: string[],
): AiVideoModelSpec {
  const ratios = ['16:9', '9:16', '1:1', '4:3', '3:4', '21:9'];
  return {
    key,
    label,
    apiBase,
    durations: secondsRange(5, 30),
    resolutions,
    aspectField: 'ratio',
    // Görselden üretimde oran sabit 'adaptive' (görselin oranı): alan gönderilmez.
    aspectRatios: { text: ratios, image: [] },
    durationField: 'duration',
    imageField: 'image_url',
    supportsImage: true,
    imagePromptRequired: true,
    audio: 'default',
    fixed: { watermark: false },
    // Seedance25ReferenceToVideoRequest: 30 görsel, 10 video (mp4/mov), 10 ses (wav/mp3); her biri 2-30 sn,
    // tür toplamı en fazla 30 sn. İstemde `@Image1`, `@Video1`, `@Audio1`. Sınırlar sağlayıcınınki (sahip isteği).
    references: {
      apiFunction: 'reference-to-video',
      fields: { image: 'image_urls', video: 'video_urls', audio: 'audio_urls' },
      max: { image: 30, video: 10, audio: 10 },
      videoTotalMaxS: 30,
      videoMaxS: 30,
      audioMaxS: 30,
      audioTotalMaxS: 30,
      minS: 2,
      aspectRatios: ratios,
      inputTypes: { video: ['video/mp4', 'video/quicktime'], audio: ['audio/mpeg', 'audio/wav'] },
      tagFormat: '@{Kind}{n}',
    },
  };
}

export const AI_VIDEO_MODEL_TABLE: AiVideoModelSpec[] = [
  {
    key: 'pika-2.5',
    label: 'Pika 2.5',
    apiBase: 'pika/pika-2.5',
    durations: [5, 10],
    resolutions: ['480p', '720p'],
    aspectField: 'aspect_ratio',
    aspectRatios: { text: ['16:9', '9:16', '1:1', '4:3'], image: [] },
    durationField: 'duration_s',
    imageField: 'image',
    supportsImage: true,
    imagePromptRequired: false,
    audio: 'none',
    fixed: {},
    references: null,
  },
  wan30Spec('wan-3.0', 'Wan 3.0', 'alibaba/wan3.0-video'),
  wan30Spec('wan-3.0-prime', 'Wan 3.0 Prime', 'alibaba/wan3.0-video-prime'),
  happyWanSpec('happywan', 'HappyWan', 'alibaba/happywan'),
  happyWanSpec('happywan-prime', 'HappyWan Prime', 'alibaba/happywan-prime'),
  {
    key: 'kling-3.0-turbo',
    label: 'Kling 3.0 Turbo',
    apiBase: 'kling/kling-3.0-turbo',
    durations: secondsRange(5, 15),
    resolutions: ['720p'],
    aspectField: 'aspect_ratio',
    aspectRatios: { text: ['16:9', '9:16', '1:1'], image: [] },
    durationField: 'duration',
    imageField: 'image_url',
    supportsImage: true,
    imagePromptRequired: false,
    audio: 'always',
    fixed: {},
    references: null,
  },
  // 2026-11-22: sesli modeller (Pika şemasında `native_audio`).
  // 4K verilmez: teklif 1080p'nin çok üstünde.
  seedanceSpec('seedance-2.6', 'Seedance 2.6', 'bytedance/seedance-2.6', ['720p', '1080p']),
  seedanceSpec('seedance-2.5', 'Seedance 2.5', 'bytedance/seedance-2.5', ['480p', '720p']),
  // 2026-12-12: Sand AI MAGI-2. OpenAPI dosyasında yok, katalogda var; alanlar teklif ucuyla sınandı
  // (gövde sıkı doğrulanıyor, fazla alan 400). 4-30 sn, yalnız 1080p, sesli (`generate_audio` varsayılan açık).
  // Görselden üretimde istem isteğe bağlı, oran da kabul ediliyor. Referans: 10 görsel, 5 video, 5 ses,
  // yalnız ses de verilebilir. Video/ses süre sınırı katalogda yok: Wan omni değerleri varsayım, canlıda sınanacak.
  {
    key: 'magi-2',
    label: 'MAGI-2',
    apiBase: 'sand-ai/magi-2',
    durations: secondsRange(5, 30),
    resolutions: ['1080p'],
    aspectField: 'ratio',
    aspectRatios: {
      text: ['16:9', '9:16', '1:1', '4:3', '3:4', '21:9'],
      image: ['16:9', '9:16', '1:1', '4:3', '3:4', '21:9'],
    },
    durationField: 'duration',
    imageField: 'image_url',
    supportsImage: true,
    imagePromptRequired: false,
    audio: 'default',
    fixed: {},
    references: {
      apiFunction: 'reference-to-video',
      fields: { image: 'image_urls', video: 'video_urls', audio: 'audio_urls' },
      max: { image: 10, video: 5, audio: 5 },
      videoTotalMaxS: 15,
      videoMaxS: 15,
      audioMaxS: 30,
      audioTotalMaxS: 5 * 30,
      minS: 0,
      aspectRatios: ['16:9', '9:16', '1:1', '4:3', '3:4', '21:9'],
      tagFormat: '{Kind} {n}',
    },
  },
  // 2026-12-12: MiniMax H3 (H3*Request). 4-15 sn, sesli; çözünürlük büyük harf ('768P'); 2K pahalı, verilmez.
  // Görselden üretimde oran alanı yok, istem her kipte zorunlu. Referans: 9 görsel (ilk 5 ücretsiz), 3 video
  // (toplam 15 sn), 3 ses; yalnız ses de verilebilir. İstemde "Image 1". Ses süre sınırı şemada yok: 15 sn varsayım.
  {
    key: 'minimax-h3',
    label: 'MiniMax H3',
    apiBase: 'minimax/h3',
    durations: secondsRange(5, 15),
    resolutions: ['768P'],
    aspectField: 'ratio',
    aspectRatios: { text: ['16:9', '9:16', '1:1', '4:3', '3:4', '21:9'], image: [] },
    durationField: 'duration',
    imageField: 'first_frame_image',
    supportsImage: true,
    imagePromptRequired: true,
    audio: 'always',
    fixed: { aigc_watermark: false },
    references: {
      apiFunction: 'reference-to-video',
      fields: { image: 'image_urls', video: 'video_urls', audio: 'audio_urls' },
      max: { image: 9, video: 3, audio: 3 },
      videoTotalMaxS: 15,
      videoMaxS: 15,
      audioMaxS: 15,
      audioTotalMaxS: 15,
      minS: 2,
      aspectRatios: ['16:9', '9:16', '1:1', '4:3', '3:4', '21:9'],
      tagFormat: '{Kind} {n}',
    },
  },
  // 2026-12-30: Meta Muse Video 2 (Muse*Request). 4-30 sn, yalnız 720p, sesli; istem her kipte zorunlu.
  // Referans: 20 görsel, 5 ses, yalnız ses de olur. Video ayrı bir uçta (video-to-video, girdi saniyesi de ücretli):
  // verilmez. Ses süre sınırı şemada yok: 30 sn varsayım. Oran verilmezse sağlayıcı 16:9 üretir (görselde de).
  {
    key: 'muse-video-2',
    label: 'Muse Video 2',
    apiBase: 'meta/muse-video-2.0',
    durations: secondsRange(5, 30),
    resolutions: ['720p'],
    aspectField: 'aspect_ratio',
    aspectRatios: {
      text: ['16:9', '9:16', '1:1', '4:3', '3:4', '21:9'],
      image: ['16:9', '9:16', '1:1', '4:3', '3:4', '21:9'],
    },
    durationField: 'duration',
    imageField: 'image_url',
    supportsImage: true,
    imagePromptRequired: true,
    audio: 'always',
    fixed: {},
    references: {
      apiFunction: 'reference-to-video',
      fields: { image: 'image_urls', video: '', audio: 'audio_urls' },
      max: { image: 20, video: 0, audio: 5 },
      videoTotalMaxS: 0,
      videoMaxS: 0,
      audioMaxS: 30,
      audioTotalMaxS: 5 * 30,
      minS: 0,
      aspectRatios: ['16:9', '9:16', '1:1', '4:3', '3:4', '21:9'],
      inputTypes: { video: [] },
      tagFormat: '@{Kind}{n}',
    },
  },
  {
    key: 'veo-3.1-fast',
    label: 'Veo 3.1 Fast',
    apiBase: 'google/veo-3.1-fast',
    durations: [4, 6, 8],
    resolutions: ['720p'],
    aspectField: 'aspect_ratio',
    aspectRatios: { text: ['16:9', '9:16'], image: [] },
    durationField: 'duration',
    imageField: '',
    // Pika'da görselden üretim ucu yok; tek görsel de referans olarak text-to-video'ya gider.
    supportsImage: false,
    imagePromptRequired: true,
    audio: 'default',
    fixed: {},
    // VeoTextToVideoRequest.reference_image_urls: en fazla 3 görsel, süre 8 sn şart. Video/ses referansı yok.
    references: {
      apiFunction: 'text-to-video',
      fields: { image: 'reference_image_urls', video: '', audio: '' },
      max: { image: 3, video: 0, audio: 0 },
      videoTotalMaxS: 0,
      videoMaxS: 0,
      audioMaxS: 0,
      audioTotalMaxS: 0,
      minS: 0,
      aspectRatios: ['16:9', '9:16'],
      inputTypes: { video: [], audio: [] },
      tagFormat: '{Kind} {n}',
      durations: [8],
    },
  },
  // 2026-12-30: Kling 4.5 (sağlayıcıda "Preview"). OpenAPI dosyasında yok; alanlar teklif ucuyla sınandı.
  // 3-45 sn, 480p/1080p; görselden üretimde oran alanı yok, istem isteğe bağlı. Ses alanı yok ve katalog sesten
  // söz etmiyor: 'default' (arayüz sessiz demez), canlıda bakılacak. Referans: yalnız 1-9 görsel, 480p, en çok
  // 44 sn, üç oran. "-official" ucu video başında referans ızgarası gösterebildiği için "-pika" ucu seçildi.
  {
    key: 'kling-4.5',
    label: 'Kling 4.5',
    apiBase: 'kling/kling-4.5-preview',
    durations: secondsRange(5, 45),
    resolutions: ['480p', '1080p'],
    aspectField: 'aspect_ratio',
    aspectRatios: { text: ['16:9', '9:16', '1:1', '4:3', '3:4', '21:9'], image: [] },
    durationField: 'duration',
    imageField: 'image_url',
    supportsImage: true,
    imagePromptRequired: false,
    audio: 'default',
    fixed: {},
    references: {
      apiFunction: 'reference-to-video-pika',
      fields: { image: 'image_urls', video: '', audio: '' },
      max: { image: 9, video: 0, audio: 0 },
      videoTotalMaxS: 0,
      videoMaxS: 0,
      audioMaxS: 0,
      audioTotalMaxS: 0,
      minS: 0,
      aspectRatios: ['16:9', '9:16', '1:1'],
      inputTypes: { video: [], audio: [] },
      tagFormat: '@{Kind}{n}',
      durations: secondsRange(5, 44),
      resolutions: ['480p'],
    },
  },
  {
    key: 'kling-4.0',
    label: 'Kling 4.0',
    apiBase: 'kling/kling-4.0',
    durations: secondsRange(5, 15),
    resolutions: ['720p'],
    aspectField: 'aspect_ratio',
    aspectRatios: { text: ['16:9', '9:16', '1:1', '21:9'], image: [] },
    durationField: 'duration',
    imageField: 'image_url',
    supportsImage: true,
    imagePromptRequired: false,
    audio: 'always',
    fixed: {},
    // Kling4OmniVideoRequest: `contents` dizisi; görsel `refer_image`, video `feature_video`, istemde `@id`.
    // Pika şeması adet vermiyor; Kling omni belgesindeki sınır (4 görsel + 1 video, video 3-10 sn) güvenli
    // başlangıç, canlı denemeyle yükseltilebilir. Ses referansı yok (yalnız hazır ses kimliği).
    references: {
      apiFunction: 'omni-video',
      body: 'contents',
      fields: { image: 'refer_image', video: 'feature_video', audio: '' },
      max: { image: 4, video: 1, audio: 0 },
      videoTotalMaxS: 10,
      videoMaxS: 10,
      audioMaxS: 0,
      audioTotalMaxS: 0,
      minS: 3,
      aspectRatios: ['16:9', '9:16', '1:1', '21:9'],
      inputTypes: { video: ['video/mp4', 'video/quicktime'], audio: [] },
      tagFormat: '@{Kind}{n}',
    },
  },
  // 2026-11-22: Pika'nın kendi modeli, sesli. Metin, görsel (ilk kare) ve referans (sıralı liste) uçları var.
  {
    key: 'pika-h3-flex',
    label: 'Pika H3 Flex',
    apiBase: 'pika/pika-h3-flex',
    durations: secondsRange(5, 15),
    // 480p/768p doğal; 1080p ve üstü 768p'den büyütme (ek ücret), şimdilik verilmez.
    resolutions: ['480p', '768p'],
    aspectField: 'aspect_ratio',
    // Görselden üretimde de oran kabul ediliyor (ilk kare kırpılır); Otomatik = ilk kareyi izler.
    aspectRatios: {
      text: ['16:9', '9:16', '1:1', '4:3', '3:4', '21:9'],
      image: ['16:9', '9:16', '1:1', '4:3', '3:4', '21:9'],
    },
    durationField: 'duration',
    imageField: 'image',
    supportsImage: true,
    imagePromptRequired: true,
    audio: 'always',
    fixed: {},
    // PikaH3FlexReferenceRequest: en fazla 9 görsel, 3 video, 3 ses (toplam 12); en az bir görsel/video şart.
    // Video/ses 2-15 sn, tür toplamı 15 sn. Şema istem etiketini belirtmiyor; istem yeniden yazıcısı
    // önizlemeleri görüyor, "Image 1" yazımı seçildi (canlıda sınanacak).
    references: {
      apiFunction: 'reference-to-video',
      body: 'list',
      requiresVisual: true,
      voiceConsentField: 'voice_consent_attested',
      fields: { image: 'image', video: 'video', audio: 'audio' },
      max: { image: 9, video: 3, audio: 3 },
      videoTotalMaxS: 15,
      videoMaxS: 15,
      audioMaxS: 15,
      audioTotalMaxS: 15,
      minS: 2,
      aspectRatios: ['16:9', '9:16', '1:1', '4:3', '3:4', '21:9'],
      tagFormat: '{Kind} {n}',
    },
  },
];

/** Ses referansı olan istekte kullanıcı beyanı şart mı (H3 Flex)? */
export const needsVoiceConsent = (spec: AiVideoModelSpec, kinds: string[]): boolean =>
  !!spec.references?.voiceConsentField && kinds.includes('audio');

/** Referans türlerinde H3 Flex kuralı: yalnız ses verilemez. */
export const hasRequiredVisual = (refs: AiVideoReferenceSpec, kinds: string[]): boolean =>
  !refs.requiresVisual || kinds.some((k) => k === 'image' || k === 'video');

export const findModelSpec = (key: string): AiVideoModelSpec | undefined =>
  AI_VIDEO_MODEL_TABLE.find((m) => m.key === key);

/** Satırda saklanan tam api_id'den model anahtarı (C14'ten kalan satırlar dahil). */
export const modelKeyOfApiId = (apiId: string): string =>
  AI_VIDEO_MODEL_TABLE.find((m) => apiId.startsWith(`${m.apiBase}/`))?.key ?? apiId;

export const apiIdOf = (spec: AiVideoModelSpec, mode: AiVideoMode): string => {
  if (mode === 'reference') return `${spec.apiBase}/${spec.references!.apiFunction}`;
  return `${spec.apiBase}/${mode === 'image' ? 'image-to-video' : 'text-to-video'}`;
};

/** Referans adresleri türe göre (C42); alanlar `spec.references.fields`ten, boş tür gövdeye girmez. */
export interface AiVideoReferenceUrls {
  image: string[];
  video: string[];
  audio: string[];
}

/** Pika'ya giden gövde (teklif ve gönderim aynı alanlar; görsel adresi `image` verilirse eklenir). */
export function buildPikaBody(
  spec: AiVideoModelSpec,
  opts: {
    prompt?: string;
    resolution: string;
    durationS: number;
    image?: string;
    aspectRatio?: string;
    referenceUrls?: AiVideoReferenceUrls;
    /** Kullanıcının ses beyanı (yalnız `voiceConsentField` olan modelde ve ses referansı varken gövdeye girer). */
    voiceConsent?: boolean;
  },
): Record<string, unknown> {
  const consentField = spec.references?.voiceConsentField;
  const consent =
    consentField && opts.voiceConsent === true && (opts.referenceUrls?.audio.length ?? 0) > 0
      ? { [consentField]: true }
      : {};
  if (opts.referenceUrls !== undefined && spec.references?.body === 'list') {
    return {
      ...(opts.prompt !== undefined && opts.prompt.length > 0 && { prompt: opts.prompt }),
      references: referenceList(spec, opts.referenceUrls),
      ...consent,
      resolution: opts.resolution,
      [spec.durationField]: opts.durationS,
      ...(opts.aspectRatio !== undefined && { [spec.aspectField]: opts.aspectRatio }),
      ...spec.fixed,
    };
  }
  if (opts.referenceUrls !== undefined && spec.references?.body === 'contents') {
    return {
      contents: referenceContents(spec, opts.prompt ?? '', opts.referenceUrls),
      resolution: opts.resolution,
      [spec.durationField]: opts.durationS,
      ...(opts.aspectRatio !== undefined && { [spec.aspectField]: opts.aspectRatio }),
      ...spec.fixed,
    };
  }
  return {
    ...(opts.prompt !== undefined && opts.prompt.length > 0 && { prompt: opts.prompt }),
    resolution: opts.resolution,
    [spec.durationField]: opts.durationS,
    ...(opts.aspectRatio !== undefined && { [spec.aspectField]: opts.aspectRatio }),
    ...(opts.image !== undefined && { [spec.imageField]: opts.image }),
    ...(opts.referenceUrls !== undefined && referenceFields(spec, opts.referenceUrls)),
    ...spec.fixed,
  };
}

/** Sağlayıcı yazımındaki tür adı (istem etiketi ve `contents` kimliği aynı adı kullanır). */
export const PROVIDER_KIND_WORD = { image: 'Image', video: 'Video', audio: 'Audio' } as const;

/** Kling 4.0: istem + referanslar; kimlik `Image1`/`Video1`, istemdeki `@Image1` bu kimliğe bağlanır. */
function referenceContents(spec: AiVideoModelSpec, prompt: string, urls: AiVideoReferenceUrls) {
  const types = spec.references!.fields;
  const refs = (['image', 'video', 'audio'] as const).flatMap((kind) =>
    urls[kind].map((url, i) => ({
      type: types[kind],
      url,
      id: `${PROVIDER_KIND_WORD[kind]}${i + 1}`,
    })),
  );
  return [{ type: 'prompt', text: prompt }, ...refs];
}

/** H3 Flex: görseller, videolar, sesler sırayla; istemdeki "Image 1" tür içindeki sıraya karşılık gelir. */
function referenceList(spec: AiVideoModelSpec, urls: AiVideoReferenceUrls) {
  const types = spec.references!.fields;
  return (['image', 'video', 'audio'] as const).flatMap((kind) =>
    urls[kind].map((url) => ({ type: types[kind], url })),
  );
}

function referenceFields(spec: AiVideoModelSpec, urls: AiVideoReferenceUrls) {
  const fields = spec.references!.fields;
  return Object.fromEntries(
    (['image', 'video', 'audio'] as const)
      .filter((kind) => urls[kind].length > 0)
      .map((kind) => [fields[kind], urls[kind]]),
  );
}

const QUOTE_PLACEHOLDER_BASE = 'https://example.com/quote-placeholder';
const QUOTE_PLACEHOLDER_EXT = { image: 'png', video: 'mp4', audio: 'mp3' } as const;

/** Teklif gövdesi için yer tutucu referans adresleri (kullanıcı dosyası teklife gitmez; fiyat yalnız "video var mı"ya bağlı). */
export function quotePlaceholderUrls(kinds: ('image' | 'video' | 'audio')[]): AiVideoReferenceUrls {
  const urls: AiVideoReferenceUrls = { image: [], video: [], audio: [] };
  kinds.forEach((kind, i) => {
    urls[kind].push(`${QUOTE_PLACEHOLDER_BASE}-${i + 1}.${QUOTE_PLACEHOLDER_EXT[kind]}`);
  });
  return urls;
}
