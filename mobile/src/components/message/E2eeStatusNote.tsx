import { StyleSheet, Text } from 'react-native';
import { t } from '@/i18n';
import { theme } from '@/theme';

/**
 * Çözülemeyen / bilinmeyen sürümlü şifreli mesajın baloncuk içeriği (E1 §4): metin yok, durum cümlesi var.
 * `unsupported` = bu uygulama sürümü o yük biçimini bilmiyor; `undecryptable` = cihaz eklenmeden önce gönderildi; `failed` = katılımdan sonra ama çözülemedi (§6.4).
 */
const KEYS = {
  unsupported: 'e2ee.unsupported',
  undecryptable: 'e2ee.beforeDevice',
  failed: 'e2ee.undecryptable',
  unverified: 'e2ee.unverified',
} as const;

export function E2eeStatusNote({ status }: { status: 'unsupported' | 'undecryptable' | 'failed' | 'unverified' }) {
  return (
    <Text style={styles.note}>{t(KEYS[status])}</Text>
  );
}

/** C62 — eski üye: mesaj ayrıldıktan sonra düzenlendi, içerik gösterilmez. */
export function EditedAfterLeaveNote() {
  return <Text style={styles.note}>{t('mobile.dm.editedAfterLeave')}</Text>;
}

/** C84 — silinmiş mesajın izi: "Bu mesaj silindi". */
export function DeletedNote() {
  return <Text style={styles.note}>{t('message.deletedTrace')}</Text>;
}

const styles = StyleSheet.create({
  note: { color: theme.colors.textMuted, fontSize: theme.fontSize.md, fontStyle: 'italic' },
});
