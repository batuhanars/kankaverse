import { Pressable, StyleSheet, Text } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { t } from '@/i18n';
import { theme } from '@/theme';

/**
 * 2026-11-28 (H3 Flex): ses eklenince kullanıcı hakkını beyan eder. 2026-11-29: Oluştur'un hemen üstünde,
 * sabit alt alanda (istemin üstündeyken metinler birbirine karışıyordu; beyan zaten Oluştur'un ön koşulu).
 */
export function AiVideoVoiceConsent({ checked, onToggle }: { checked: boolean; onToggle: () => void }) {
  return (
    <Pressable
      onPress={onToggle}
      accessibilityRole="checkbox"
      accessibilityState={{ checked }}
      style={styles.consent}
    >
      <Ionicons
        name={checked ? 'checkbox' : 'square-outline'}
        size={22}
        color={checked ? theme.colors.accent500 : theme.colors.textSecondary}
      />
      <Text style={styles.text}>{t('aiVideo.voiceConsent')}</Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  consent: { flexDirection: 'row', alignItems: 'flex-start', gap: 10, marginBottom: 10 },
  text: { flex: 1, color: theme.colors.textPrimary, fontSize: theme.fontSize.sm },
});
