import { FlatList, Pressable, StyleSheet, View } from 'react-native';
import type { AttachmentDto } from '@/api/messages';
import { AttachmentView } from '../AttachmentView';
import { useChannelSearchTab } from '@/hooks/useChannelSearchTab';
import { MessageEmpty, MessageError, MessageLoading } from '../message/MessageStates';
import { t } from '@/i18n';
import { theme } from '@/theme';

interface Row {
  attachment: AttachmentDto;
  messageId: string;
}

interface Props {
  channelId: string;
  onOpenMessage: (messageId: string) => void;
}

/**
 * Sprint M2c contract §4.3 — "Dosyalar" sekmesi: `has=file` (§2'de daraltıldı — artık yalnız
 * medya-DIŞI ekler). Ek listesi: `AttachmentView` (tür ikonu + dosya adı + boyut + scanStatus,
 * ikinci kez yazılmadı — T&S kapısı tek yerde).
 *
 * Client-side ek filtresi (image/video hariç tutma) sunucunun `has=file` tanımıyla BİREBİR aynı
 * kural (contract §2 tablosu) — burada TEKRARLANIYOR çünkü bir mesajın birden fazla eki olabilir
 * ve bunlardan biri görsel biri değilse (karma ek), yalnız medya-dışı olanı bu sekmede gösterilir.
 *
 * M3b §5.1 — `guildId` düştü (kanal kapsamlı uç); ortam kanalı ve DM aynı bileşeni kullanır.
 */
export function ChannelFilesTab({ channelId, onOpenMessage }: Props) {
  const { state, messages, errorMessage, retry } = useChannelSearchTab(channelId, 'file');

  const rows: Row[] = messages.flatMap((m) =>
    (m.attachments ?? [])
      .filter((a) => !a.contentType.startsWith('image/') && !a.contentType.startsWith('video/'))
      .map((a) => ({ attachment: a, messageId: m.id })),
  );

  if (state === 'loading') return <MessageLoading />;
  if (state === 'error') return <MessageError message={errorMessage} onRetry={retry} />;
  if (rows.length === 0) return <MessageEmpty message={t('mobile.channelDetails.filesEmpty')} />;

  return (
    <FlatList
      data={rows}
      keyExtractor={(r) => r.attachment.id}
      contentContainerStyle={styles.list}
      renderItem={({ item }) => (
        <Pressable onPress={() => onOpenMessage(item.messageId)} style={styles.row}>
          {/* Tür ikonu artık kartın kendi içinde (AttachmentView, 2026-12-01). */}
          <View style={styles.attachmentWrap}>
            <AttachmentView attachment={item.attachment} />
          </View>
        </Pressable>
      )}
    />
  );
}

const styles = StyleSheet.create({
  list: { padding: theme.layout.panelGap, gap: 4 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  attachmentWrap: { flex: 1 },
});
