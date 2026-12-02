import { useEffect, useState } from 'react';
import { ActivityIndicator, Image, StyleSheet, Text, View } from 'react-native';
import type { GestureType } from 'react-native-gesture-handler';
import { Ionicons } from '@expo/vector-icons';
import { ImageViewer } from './ImageViewer';
import { MediaPressable } from './message/MediaPressable';
import { VoicePlayer } from './message/VoicePlayer';
import { VideoCard } from './message/VideoCard';
import { AudioFilePlayer } from './message/AudioFilePlayer';
import { OpenFileError, openWithSystem } from './message/openWithSystem';
import { isVoiceNote } from '@/utils/attachmentUpload';
import { attachmentsApi } from '@/api/attachments';
import { extractErrorMessage } from '@/api/errors';
import { ScanStatus, type AttachmentDto } from '@/api/messages';
import { t } from '@/i18n';
import { theme } from '@/theme';

/**
 * Sohbette görsel genişliği ve çok dikey görselin (uzun ekran görüntüsü) yükseklik sınırı.
 * Sahip 2026-11-09: 280 → 250 → 220'ye döndü. "Küçük" şikâyetinin asıl sebebi genişlik değil, ilk
 * girişte kalan 160'lık yükseklikti (bkz. `fitStyle`).
 */
const CHAT_IMAGE_WIDTH = 220;
const CHAT_IMAGE_MAX_HEIGHT = 380;
// Görsel boyutu sunucuda yok, ilk yüklemede öğrenilir. Liste satırı geri gelince kutu yeniden zıplamasın.
const knownRatios = new Map<string, number>();

/**
 * Görselin tamamını oranını bozmadan gösteren ölçü; sınırı aşan dikey görsel daralır, kırpılmaz.
 *
 * 🔴 Yükseklik HER ZAMAN sayı. Eskiden `height: undefined` + `aspectRatio` veriliyordu: oran ilk
 * yüklemede gelince stil güncellemesinde `undefined` önceki 160'ı SİLMEDİ, genişlik+yükseklik birlikte
 * dolu olunca `aspectRatio` yok sayıldı ve görsel 160'a sığdırılıp küçük kaldı. Geri dönünce oran baştan
 * bilindiği için 160 hiç yazılmıyor, doğru çıkıyordu (sahip 2026-11-09, üç tur sürdü).
 */
function fitStyle(ratio: number) {
  const width = Math.min(CHAT_IMAGE_WIDTH, CHAT_IMAGE_MAX_HEIGHT * ratio);
  return { width, height: width / ratio };
}

// Sprint M1a contract §5.5 (🔴 T&S kapısı) — web/src/components/shared/AttachmentView.vue ile
// BİREBİR aynı kural: mesajdaki ek nesnesi URL içermez, adres GET /attachments/:id'den alınır.
// scanStatus CLEAN değilse görsel YÜKLENMEZ. Bu bir T&S kapısıdır — kapıyı istemcide gevşetme.
export function AttachmentView({
  attachment,
  size,
  interactive = false,
  onShowInChat,
  isMine = false,
  doubleTap,
}: {
  attachment: AttachmentDto;
  /**
   * Sprint M2c — kanal detay "Medya" ızgarası bu bileşeni SABİT KARE hücrelerde tekrar kullanır
   * (T&S taraması/durum mantığını ikinci kez yazmamak için). Verilmezse mesaj balonu ölçüsü
   * (220x160) değişmeden kalır — mevcut çağıran (`MessageBubble`) etkilenmez.
   */
  size?: number;
  /**
   * Sprint M3c R2 — dokunma davranışı (görsel → tam ekran, dosya → sistemde aç).
   *
   * 🔴 Varsayılan KAPALI ve bu bilinçli: kanal detayının Medya/Dosyalar sekmelerinde bu bileşen
   * ZATEN bir `Pressable` içinde duruyor ve orada dokunuş "mesaja git" demek. Varsayılanı açık
   * yapsaydım iç içe iki dokunma hedefi olur, içteki kazanır ve o sekmelerdeki gezinme sessizce
   * bozulurdu. Yalnız mesaj balonu (`MessageBubble`) açık geçiyor.
   *
   * 🔴 Medya ızgarası (sahip kararı 2026-09-01) artık İSTİSNA: orada da dokunuş büyütüyor, dış
   * `Pressable` kaldırıldı (bkz. `ChannelMediaTab`). "Mesaja git" kaybolmadı, tam ekrandaki
   * düğmeye taşındı (`onShowInChat`). Dosyalar sekmesi eski davranışta kaldı.
   */
  interactive?: boolean;
  /**
   * Verilirse tam ekranda "Mesajda göster" düğmesi çıkar ve dokununca çağrılır. Yalnız medya
   * ızgarası geçiyor — sohbette zaten mesajın yanındasın.
   */
  onShowInChat?: () => void;
  /** M6b — oynatıcı rengi için: kendi baloncuğumda Kor zemin üstünde `accent400` (M6a §4). */
  isMine?: boolean;
  /** C46 §6.1 — baloncuğun çift dokunma jesti; verilince ekin tek dokunuşu onun başarısızlığını bekler. */
  doubleTap?: GestureType;
}) {
  const isImage = attachment.contentType.startsWith('image/');
  const isClean = attachment.scanStatus === ScanStatus.CLEAN;
  const isPending = attachment.scanStatus === ScanStatus.PENDING;
  const isFlagged = attachment.scanStatus === ScanStatus.FLAGGED;
  const sizeStyle = size ? { width: size, height: size, marginTop: 0 } : undefined;

  const [imageUrl, setImageUrl] = useState<string | null>(null);
  const [imageError, setImageError] = useState(false);
  const [ratio, setRatio] = useState(() => knownRatios.get(attachment.id) ?? null);
  const [viewerOpen, setViewerOpen] = useState(false);
  // Tam ekran KENDİ adresini alır (küçük resminkini yeniden kullanmaz) — sebebi `openViewer`de.
  const [viewerUrl, setViewerUrl] = useState<string | null>(null);
  const [viewerError, setViewerError] = useState('');
  const [opening, setOpening] = useState(false);
  const [openError, setOpenError] = useState('');

  // Yükleme düşünce adres BİR KEZ tazelenir (web `onImageError` ile aynı kural). Sahip bulgusu
  // 2026-11-12: gönderenin kendi görseli koyu boş kutu kaldı, alıcılar görüyordu. `onError` yoktu,
  // düşen yükleme sessiz kalıyor ve hiç yeniden denenmiyordu. Tek deneme: kalıcı hatada döngü olmasın.
  const [urlAttempt, setUrlAttempt] = useState(0);

  useEffect(() => {
    if (!isImage || !isClean) return;
    let cancelled = false;
    attachmentsApi
      .getUrl(attachment.id)
      .then((res) => {
        if (!cancelled) setImageUrl(res.url);
      })
      .catch(() => {
        if (!cancelled) setImageError(true);
      });
    return () => {
      cancelled = true;
    };
  }, [attachment.id, isImage, isClean, urlAttempt]);

  function onImageError() {
    if (urlAttempt > 0) {
      setImageError(true);
      return;
    }
    setImageUrl(null);
    setUrlAttempt(1);
  }

  /**
   * Sprint M3c R2 — dosyayı aç.
   *
   * 🔴 Adres yine `GET /attachments/:id`'den alınır: erişim kontrolü (üyelik + yaş kapıları) ve
   * tarama kapısı SUNUCUDA. CLEAN olmayan ek zaten dokunulabilir değil; olsaydı bile sunucu 403
   * dönerdi. İstemci ne ikinci bir kapı kuruyor ne var olanı baypas ediyor.
   *
   * Hangi türü açabileceğini tahmin etmeye çalışmıyoruz: onu sistem bilir, uydurma bir
   * "desteklenmiyor" listesi yanlış negatif üretirdi.
   *
   * C84 §2.2 — dosya önbelleğe iner ve Android'in kendi açıcısına verilir ("Birlikte aç" paneli, WhatsApp
   * davranışı). Eski yol uygulama içi tarayıcı sekmesiydi (D38) ve Chrome'un geçmiş/çerezlerini paylaşıyordu
   * (D36); o yol kaldırıldı. Dönen tekerlek artık gerçekten indirme anlamına geliyor.
   */
  async function openFile() {
    if (opening) return;
    setOpening(true);
    setOpenError('');
    try {
      const { url } = await attachmentsApi.getUrl(attachment.id);
      await openWithSystem(attachment, url);
    } catch (e) {
      // Ham hata metni/durum kodu ekrana basılmaz: kendi nedenimizse Türkçe metin, değilse sunucunun mesajı.
      if (e instanceof OpenFileError) {
        setOpenError(t(e.reason === 'noApp' ? 'mobile.attachment.noApp' : 'mobile.attachment.downloadFailed'));
      } else {
        setOpenError(extractErrorMessage(e));
      }
    } finally {
      setOpening(false);
    }
  }

  /**
   * Sprint M3c R2-B — tam ekranı aç ve adresi **o anda** tazele.
   *
   * 🔴 Küçük resmin adresi yeniden KULLANILMAZ: presigned GET ömrü 300 sn
   * (`storage.service.ts` `PRESIGN_EXPIRES_SECONDS`). Sohbet 5 dakikadan uzun açık kaldığında
   * eski adres ölür ve tam ekran sessizce siyah açılırdı; görsel önbelleğine güvenmek garanti
   * değil. İstek kullanıcı niyetiyle tetikleniyor — listedeki her ek için değil, dokunulan tek ek
   * için, yani "N ek = N istek" endişesi doğmuyor.
   *
   * Yan kazanç: tarama kapısı burada **ikinci kez** doğrulanıyor. Mesaj listede dururken ek
   * `FLAGGED`'a çevrilmişse sunucu 403 döner (`ATTACHMENT_BLOCKED`) ve kullanıcı sebebini görür —
   * eski adres cebimizde diye kapalı bir içeriği açmış olmayız.
   */
  function openViewer() {
    setViewerOpen(true);
    setViewerUrl(null);
    setViewerError('');
    attachmentsApi
      .getUrl(attachment.id)
      .then((res) => setViewerUrl(res.url))
      .catch((e) => setViewerError(extractErrorMessage(e)));
  }

  if (isImage) {
    // PENDING — kural: "Görsel YÜKLENMEZ" (contract §5.5 tablosu). Taranmamış medya asla gösterilmez.
    // 🔴 Aşağıdaki dört erken dönüş aynı zamanda DOKUNMA KAPISI: hiçbiri `Pressable` içine
    // sarılmaz, yani CLEAN olmayan (ya da adresi henüz alınmamış) görsel büyütülemez.
    if (isPending) {
      return (
        <View style={[styles.statusBadge, sizeStyle]}>
          <Text style={styles.statusText}>{t('attachment.processing')}</Text>
        </View>
      );
    }
    if (isFlagged) {
      return (
        <View style={[styles.statusBadge, sizeStyle]}>
          <Text style={styles.statusText}>{t('attachment.blocked')}</Text>
        </View>
      );
    }
    if (imageError) {
      return (
        <View style={[styles.statusBadge, sizeStyle]}>
          <Text style={styles.statusText}>{t('attachment.notReady')}</Text>
        </View>
      );
    }
    if (!imageUrl) {
      return (
        <View style={[styles.statusBadge, sizeStyle]}>
          <ActivityIndicator size="small" color={theme.colors.textMuted} />
        </View>
      );
    }

    // Sprint M2c ızgarası (`size`) kare hücrede kırpar; sohbette görselin tamamı görünür.
    const thumbnail = (
      <Image
        source={{ uri: imageUrl }}
        style={[styles.image, size ? sizeStyle : ratio ? fitStyle(ratio) : null]}
        resizeMode={size ? 'cover' : 'contain'}
        onError={onImageError}
        onLoad={(e) => {
          const { width, height } = e.nativeEvent.source;
          if (size || !width || !height) return;
          knownRatios.set(attachment.id, width / height);
          setRatio(width / height);
        }}
      />
    );
    if (!interactive) return thumbnail;

    return (
      <>
        <MediaPressable
          doubleTap={doubleTap}
          onPress={openViewer}
          accessibilityRole="imagebutton"
          accessibilityLabel={t('mobile.attachment.viewImage')}
        >
          {thumbnail}
        </MediaPressable>

        {/* Tam ekran görüntüleyici (yakınlaştırmalı) — sunum `ImageViewer`e taşındı; adres alma ve
            T&S kapısı BURADA kaldı, o bileşen kendi başına hiçbir şey indirmiyor. */}
        <ImageViewer
          visible={viewerOpen}
          url={viewerUrl}
          errorMessage={viewerError}
          onClose={() => setViewerOpen(false)}
          saveTarget={attachment}
          onShowInChat={
            onShowInChat
              ? () => {
                  // Önce kapan: görüntüleyici açık kalırsa altta gezinme olur ve kullanıcı geri
                  // dönünce hâlâ tam ekranda bulur kendini.
                  setViewerOpen(false);
                  onShowInChat();
                }
              : undefined
          }
        />
      </>
    );
  }

  // M6b §2 — ses eki oynatıcı olarak çizilir (dosya kutusu olarak DEĞİL). CLEAN değilse oynatıcı
  // çizilmez, aşağıdaki rozet kendi sebebini ("İşleniyor…" / "Bu içerik kaldırıldı.") yazar.
  if (attachment.contentType.startsWith('audio/') && isClean) {
    // Sesli mesaj dalga formlu oynatıcıda; yüklenen ses dosyası (müzik vb.) kulaklıklı kartta.
    return isVoiceNote(attachment) ? (
      <VoicePlayer attachment={attachment} isMine={isMine} doubleTap={doubleTap} />
    ) : (
      <AudioFilePlayer attachment={attachment} isMine={isMine} doubleTap={doubleTap} />
    );
  }

  // M6c §2 — video küçük resim kartı olarak çizilir; CLEAN değilse aşağıdaki rozet sebebini yazar.
  if (attachment.contentType.startsWith('video/') && isClean) {
    return <VideoCard attachment={attachment} doubleTap={doubleTap} />;
  }

  // Görsel değil — dosya kartı: tür ikonu + ad + "DOCX · 489.1 KB". CLEAN ise dokununca sistemde açılır.
  // Sahip 2026-12-01: kart eskiden yalnız ad + boyuttu ve zemini karşı baloncukla aynı renkti
  // (`bgElevated`), dosya olduğu anlaşılmıyordu. Zemin artık baloncuktan ayrışan ince bir katman.
  const canOpen = interactive && isClean;
  const kind = fileKind(attachment);
  const ext = fileExtension(attachment.filename);
  const tint = isMine ? theme.colors.bubbleOwn : KIND_COLOR[kind];
  const status = isPending ? t('attachment.processing') : isFlagged ? t('attachment.blocked') : null;
  const meta = status ?? [ext, formatBytes(attachment.size)].filter(Boolean).join(' · ');
  const badge = (
    <View style={[styles.fileBadge, canOpen && styles.fileBadgeTouch]}>
      <View style={[styles.fileIcon, { backgroundColor: isMine ? theme.colors.textPrimary : `${tint}26` }]}>
        <Ionicons name={KIND_ICON[kind]} size={22} color={tint} />
      </View>
      <View style={styles.fileText}>
        <Text style={styles.fileName} numberOfLines={2}>
          {attachment.filename}
        </Text>
        <Text style={[styles.fileMeta, isMine && styles.fileMetaMine]}>{meta}</Text>
      </View>
      {opening ? (
        <ActivityIndicator size="small" color={isMine ? theme.colors.textPrimary : theme.colors.accent500} />
      ) : canOpen ? (
        <Ionicons
          name="download-outline"
          size={20}
          color={isMine ? theme.colors.textPrimary : theme.colors.accent500}
        />
      ) : null}
    </View>
  );

  // 🔴 CLEAN değilse dokunulabilir DEĞİL — rozet kendi sebebini ("İşleniyor…" / "Bu içerik
  // kaldırıldı.") yazmaya devam eder. Dokunulup hiçbir şey olmaması da yanlış olurdu.
  if (!canOpen) return badge;

  return (
    <View>
      <MediaPressable
        doubleTap={doubleTap}
        onPress={() => void openFile()}
        accessibilityRole="button"
        accessibilityLabel={t('mobile.attachment.openFile')}
      >
        {badge}
      </MediaPressable>
      {openError ? <Text style={styles.openError}>{openError}</Text> : null}
    </View>
  );
}

/**
 * Dosya kartının tür ailesi. Her MIME için ayrı ikon değil, göze tanıdık birkaç aile; renkler web'in
 * dosya kartıyla aynı mantık (PDF kırmızı, belge mavi), yeni aileler mevcut semantik token'lardan.
 */
type FileKind = 'pdf' | 'doc' | 'sheet' | 'slides' | 'archive' | 'audio' | 'text' | 'other';

const KIND_ICON: Record<FileKind, keyof typeof Ionicons.glyphMap> = {
  pdf: 'document-text',
  doc: 'document-text',
  sheet: 'grid',
  slides: 'easel',
  archive: 'archive',
  audio: 'musical-notes',
  text: 'reader',
  other: 'document',
};

const KIND_COLOR: Record<FileKind, string> = {
  pdf: theme.colors.danger,
  doc: theme.colors.info,
  sheet: theme.colors.success,
  slides: theme.colors.warning,
  archive: theme.colors.textSecondary,
  audio: theme.colors.accent500,
  text: theme.colors.textSecondary,
  other: theme.colors.accent500,
};

const EXT_KIND: Record<string, FileKind> = {
  pdf: 'pdf',
  doc: 'doc',
  docx: 'doc',
  odt: 'doc',
  rtf: 'doc',
  xls: 'sheet',
  xlsx: 'sheet',
  ods: 'sheet',
  csv: 'sheet',
  ppt: 'slides',
  pptx: 'slides',
  odp: 'slides',
  zip: 'archive',
  rar: 'archive',
  '7z': 'archive',
};

function fileExtension(filename: string): string {
  const dot = filename.lastIndexOf('.');
  if (dot <= 0 || dot === filename.length - 1) return '';
  const ext = filename.slice(dot + 1);
  return ext.length <= 5 ? ext.toUpperCase() : '';
}

function fileKind(attachment: AttachmentDto): FileKind {
  const byExt = EXT_KIND[fileExtension(attachment.filename).toLowerCase()];
  if (byExt) return byExt;
  if (attachment.contentType.startsWith('audio/')) return 'audio';
  if (attachment.contentType.startsWith('text/')) return 'text';
  return 'other';
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

const styles = StyleSheet.create({
  statusBadge: {
    marginTop: 6,
    paddingVertical: 8,
    paddingHorizontal: 10,
    borderRadius: theme.radius.sm,
    backgroundColor: theme.colors.bgElevated,
    alignSelf: 'flex-start',
  },
  statusText: {
    color: theme.colors.textMuted,
    fontSize: theme.fontSize.sm,
  },
  image: {
    marginTop: 6,
    width: CHAT_IMAGE_WIDTH,
    // M6a — dar ekranda (320dp) baloncuğun iç genişliği görsel genişliğinin altına inebiliyor, taşmasın.
    maxWidth: '100%',
    height: 160,
    borderRadius: theme.radius.sm,
    backgroundColor: theme.colors.bgElevated,
  },
  fileBadge: {
    marginTop: 6,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    padding: 8,
    paddingRight: 12,
    borderRadius: theme.radius.md,
    // Baloncuğun içinde (karşı taraf `bgElevated`, kendi `bubbleOwn`) ayrışsın diye düz renk değil,
    // her iki zemini de hafifçe açan yarı saydam katman.
    backgroundColor: theme.colors.borderStrong,
    width: 260,
    maxWidth: '100%',
  },
  /** Dokunulabilir hâlde 44dp hedef; salt-gösterim hâlinde rozet eskisi gibi ince kalır. */
  fileBadgeTouch: {
    minHeight: theme.layout.inputMinHeight,
  },
  fileIcon: {
    width: 40,
    height: 40,
    borderRadius: theme.radius.sm,
    alignItems: 'center',
    justifyContent: 'center',
  },
  fileText: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  fileName: {
    color: theme.colors.textPrimary,
    fontSize: theme.fontSize.sm,
    fontWeight: '500',
  },
  fileMeta: {
    color: theme.colors.textMuted,
    fontSize: theme.fontSize.xs,
  },
  // Kor zeminde soluk metin okunmuyor (bkz. tokens.ts bubbleOwn notu) → ikincil metin textBody.
  fileMetaMine: {
    color: theme.colors.textBody,
  },
  openError: {
    marginTop: 4,
    color: theme.colors.danger,
    fontSize: theme.fontSize.xs,
    maxWidth: 260,
  },
});
