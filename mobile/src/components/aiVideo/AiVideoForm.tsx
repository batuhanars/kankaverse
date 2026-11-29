import { StyleSheet, Text, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { t } from '@/i18n';
import { theme } from '@/theme';
import { AiVideoAttachments } from './AiVideoAttachments';
import { IMAGE_ONLY, refsLimitsOf } from './aiVideoRefs';
import { AiVideoPrompt } from './AiVideoPrompt';
import { Segmented } from './Segmented';
import type { useAiVideo } from './useAiVideo';

/** Birden çok model açıksa seçici (etiket; sessiz modele "sessiz" eki); tek modelde bilgi gösterilmez (C42 §2). */
function ModelRow({ ai }: { ai: ReturnType<typeof useAiVideo> }) {
  const { form } = ai;
  const models = form.options?.models ?? [];
  if (models.length < 2) return null;
  const audioLabel = (m: { audio: string; label: string }) =>
    m.audio === 'none' ? t('aiVideo.audioNone', { label: m.label }) : m.label;
  return (
    <Segmented
      label={t('aiVideo.modelLabel')}
      options={models.map((m) => ({ value: m.key, text: audioLabel(m) }))}
      value={form.model}
      onChange={form.pickModel}
    />
  );
}

/** Bilinmeyen sağlayıcı değeri arayüzü kırmaz: etiket yoksa oranın kendisi yazılır. */
const ratioLabel = (r: string) => {
  const key = `aiVideo.ratio.r${r.replace(':', 'x')}`;
  const label = t(key);
  return label === key ? r : label; // t eksik anahtarda anahtarı döner
};

/** Çözünürlük/süre/ölçü seçicileri (web `AiVideoOptions` alt kısmı). */
function Options({ ai }: { ai: ReturnType<typeof useAiVideo> }) {
  const { form } = ai;
  return (
    <View style={styles.group}>
      {form.current ? (
        <>
          <Segmented
            label={t('aiVideo.resolutionLabel')}
            options={form.current.resolutions.map((r) => ({ value: r, text: r }))}
            value={form.resolution}
            onChange={form.setResolution}
          />
          <Segmented
            label={t('aiVideo.durationLabel')}
            options={form.durations.map((d) => ({ value: d, text: t('aiVideo.durationOption', { sec: d }) }))}
            value={form.durationS}
            onChange={form.setDurationS}
          />
          <Segmented
            label={t('aiVideo.aspectLabel')}
            options={[
              { value: '', text: t('aiVideo.aspectAuto') },
              ...form.aspectRatios.map((r) => ({ value: r, text: ratioLabel(r) })),
            ]}
            value={form.aspectRatio}
            onChange={form.setAspectRatio}
          />
          {form.mode === 'image' && form.aspectRatios.length === 0 ? (
            <Text style={styles.hint}>{t('aiVideo.aspectFromImage')}</Text>
          ) : form.ratioMakesReference ? (
            <Text style={styles.hint}>{t('aiVideo.aspectMakesReference')}</Text>
          ) : null}
        </>
      ) : null}
    </View>
  );
}

/** C42 sırası: model (yalnız çoklu), ekler, istem (@ ile), seçenekler. */
export function AiVideoForm({
  ai,
  onPromptLayout,
}: {
  ai: ReturnType<typeof useAiVideo>;
  /** İstem alanının form içindeki üst konumu; form kaydırma içeriğinin en üstünde olduğundan kaydırma konumuyla aynı. */
  onPromptLayout?: (y: number) => void;
}) {
  const { refs } = ai;
  const limits = refsLimitsOf(ai.form.current);
  return (
    <View style={styles.group}>
      <ModelRow ai={ai} />
      {/* Ek kabul etmeyen modelde (Veo) şerit yok; önceki modelden kalan ek varsa kaldırılabilsin diye görünür
          kalır, ekleme kapalı (sunucu o kipi zaten reddeder). */}
      {limits || refs.items.length > 0 ? (
        <AiVideoAttachments
          refs={limits ?? IMAGE_ONLY}
          items={refs.items}
          labels={refs.labels}
          thumbs={refs.thumbs}
          mode={ai.form.mode}
          error={refs.addError}
          disabled={ai.locked || !limits}
          onPickMedia={() => void refs.pickMedia()}
          onPickAudio={() => void refs.pickAudio()}
          onRemove={ai.removeRef}
        />
      ) : null}
      {/* 2026-11-28 (H3 Flex): yalnız ses verilemez. 2026-11-29: formdaki tek engel bu, uyarı tonunda kutu
          (Oluştur'un neden kapalı olduğunu söyler). Ses beyanı alttaki sabit alanda (AiVideoVoiceConsent). */}
      {ai.form.needsVisual ? (
        <View style={styles.warn} accessibilityRole="alert">
          <Ionicons name="warning-outline" size={18} color={theme.colors.warning} />
          <Text style={styles.warnText}>{t('aiVideo.needsVisual')}</Text>
        </View>
      ) : null}
      <View style={styles.field} onLayout={(e) => onPromptLayout?.(e.nativeEvent.layout.y)}>
        <Text style={styles.label}>{t('aiVideo.promptLabel')}</Text>
        <AiVideoPrompt
          value={ai.prompt}
          onChange={ai.setPrompt}
          items={refs.items}
          labels={refs.labels}
          thumbs={refs.thumbs}
          placeholder={t(
            refs.items.length > 0 && ai.form.mode !== 'image' ? 'aiVideo.promptPlaceholderRefs' : 'aiVideo.promptPlaceholder',
          )}
          editable
        />
      </View>
      <Options ai={ai} />
    </View>
  );
}

const styles = StyleSheet.create({
  group: { gap: 14 },
  field: { gap: 6 },
  label: { color: theme.colors.textSecondary, fontSize: theme.fontSize.sm, fontWeight: '600' },
  hint: { color: theme.colors.textMuted, fontSize: theme.fontSize.xs, marginTop: -6 },
  warn: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderRadius: theme.radius.md,
    backgroundColor: theme.colors.warningSubtle,
  },
  warnText: { flex: 1, color: theme.colors.warning, fontSize: theme.fontSize.sm },
});
