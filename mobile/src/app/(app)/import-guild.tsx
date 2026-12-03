import { useState } from 'react';
import {
  ActivityIndicator,
  KeyboardAvoidingView,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { Stack, useRouter } from 'expo-router';
import { guildsApi } from '@/api/guilds';
import { extractErrorCode, extractErrorMessage } from '@/api/errors';
import { EmailVerificationBanner } from '@/components/EmailVerificationBanner';
import { useAuthStore } from '@/stores/auth';
import { t } from '@/i18n';
import { theme } from '@/theme';

// `api/.../import-discord-template.dto.ts`: template @MaxLength(200). Kaynak DTO, burası aynası.
const TEMPLATE_MAX = 200;

// "Discord'dan İçe Aktar" — web `ServerModal` `import` adımının mobil karşılığı. Aynı uç, aynı
// metinler. Yalnız yapı taşınır (kategori, kanal, rol); bilgi notu bunu kullanıcıya söyler.
// E-posta kapısı `new-guild.tsx` ile aynı: istemci kilitlemez, sunucunun cevabını gösterir.
// Stiller `new-guild` ile benzer; iki kullanım, Rule of Three gereği henüz ortaklaştırılmadı.
export default function ImportGuildScreen() {
  const router = useRouter();
  const emailVerified = useAuthStore((s) => s.user?.emailVerified ?? true);
  const [template, setTemplate] = useState('');
  const [importing, setImporting] = useState(false);
  const [errorMessage, setErrorMessage] = useState('');
  const [needsVerification, setNeedsVerification] = useState(false);

  const trimmed = template.trim();
  const canSubmit = trimmed.length > 0 && !importing;

  async function onImport() {
    if (!canSubmit) return;
    setImporting(true);
    setErrorMessage('');
    setNeedsVerification(false);
    try {
      const guild = await guildsApi.importDiscordTemplate(trimmed);
      router.replace({ pathname: '/(app)/(tabs)/home', params: { joinedGuildId: guild.id } });
    } catch (e) {
      if (extractErrorCode(e) === 'EMAIL_NOT_VERIFIED') {
        setNeedsVerification(true);
      }
      setErrorMessage(extractErrorMessage(e));
    } finally {
      setImporting(false);
    }
  }

  return (
    <KeyboardAvoidingView style={styles.flex} behavior="padding">
      <Stack.Screen options={{ title: t('guild.modal.importTitle') }} />

      <View style={styles.body}>
        <Text style={styles.description}>{t('guild.modal.importDesc')}</Text>

        {(!emailVerified || needsVerification) && <EmailVerificationBanner />}

        <Text style={styles.label}>{t('guild.modal.importLabel')}</Text>
        <TextInput
          value={template}
          onChangeText={setTemplate}
          placeholder={t('guild.modal.importPlaceholder')}
          placeholderTextColor={theme.colors.textMuted}
          style={styles.input}
          maxLength={TEMPLATE_MAX}
          autoCapitalize="none"
          autoCorrect={false}
          keyboardType="url"
          returnKeyType="done"
          onSubmitEditing={onImport}
        />
        <Text style={styles.note}>{t('guild.modal.importNote')}</Text>

        {errorMessage ? <Text style={styles.error}>{errorMessage}</Text> : null}

        <Pressable
          onPress={onImport}
          disabled={!canSubmit}
          style={[styles.primaryButton, !canSubmit && styles.primaryButtonDisabled]}
        >
          {importing ? (
            <ActivityIndicator color={theme.colors.textPrimary} />
          ) : (
            <Text style={styles.primaryButtonText}>{t('guild.modal.importButton')}</Text>
          )}
        </Pressable>
      </View>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  flex: {
    flex: 1,
    backgroundColor: theme.colors.bgContent,
  },
  body: {
    padding: theme.layout.panelGap,
    gap: 10,
  },
  description: {
    color: theme.colors.textMuted,
    fontSize: theme.fontSize.sm,
    lineHeight: 20,
  },
  label: {
    color: theme.colors.textSecondary,
    fontSize: theme.fontSize.xs,
    fontWeight: '700',
    marginTop: 6,
  },
  input: {
    minHeight: theme.layout.inputMinHeight,
    borderRadius: theme.radius.md,
    borderWidth: 1,
    borderColor: theme.colors.borderStrong,
    backgroundColor: theme.colors.bgElevated,
    color: theme.colors.textPrimary,
    fontSize: theme.fontSize.base,
    paddingHorizontal: 12,
  },
  note: {
    color: theme.colors.textMuted,
    fontSize: theme.fontSize.xs,
    lineHeight: 17,
  },
  error: {
    color: theme.colors.danger,
    fontSize: theme.fontSize.sm,
  },
  primaryButton: {
    minHeight: theme.layout.inputMinHeight,
    borderRadius: theme.radius.md,
    backgroundColor: theme.colors.accent500,
    alignItems: 'center',
    justifyContent: 'center',
    marginTop: 6,
  },
  primaryButtonDisabled: {
    opacity: 0.5,
  },
  primaryButtonText: {
    color: theme.colors.textPrimary,
    fontSize: theme.fontSize.base,
    fontWeight: '700',
  },
});
