import { useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native';
import * as Clipboard from 'expo-clipboard';
import { VideoView, useVideoPlayer } from 'expo-video';
import type { AiVideoDto } from '@/api/aiVideo';
import { t } from '@/i18n';
import { theme } from '@/theme';
import type { AiVideoPhase } from './useAiVideoActions';

interface Props {
  row: AiVideoDto;
  mode: 'chat' | 'media' | 'view';
  busy: boolean;
  /** Süren eylem: yalnız ilgili düğme döner ve ne yaptığını yazar (yavaş ağda belli olsun). */
  phase: AiVideoPhase | null;
  deleting: boolean;
  error: string;
  modelLabel?: string;
  onSave: () => void;
  onPrimary: () => void;
  onNew: () => void;
  onDelete: () => void;
}

function Player({ url }: { url: string }) {
  const player = useVideoPlayer(url, (p) => {
    p.loop = true;
    p.play();
  });
  return <VideoView player={player} style={styles.video} nativeControls contentFit="contain" />;
}

const COPIED_MS = 1500;

function CopyPrompt({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );
  async function copy() {
    await Clipboard.setStringAsync(text);
    setCopied(true);
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => setCopied(false), COPIED_MS);
  }
  return (
    <Pressable onPress={copy} style={[styles.btn, styles.ghost, styles.copy]} accessibilityRole="button">
      <Text style={styles.ghostText}>{t(copied ? 'aiVideo.promptCopied' : 'aiVideo.copyPrompt')}</Text>
    </Pressable>
  );
}

interface ActionProps {
  label: string;
  /** Doluysa düğme dönüyor demektir; etiket yerine bu metin yazar. */
  activeLabel?: string | null;
  disabled: boolean;
  kind: 'ghost' | 'primary' | 'danger';
  onPress: () => void;
}

function ActionButton({ label, activeLabel, disabled, kind, onPress }: ActionProps) {
  const textStyle = styles[`${kind}Text`];
  return (
    <Pressable
      onPress={onPress}
      disabled={disabled}
      style={[styles.btn, styles[kind], disabled && !activeLabel && styles.off]}
      accessibilityRole="button"
      accessibilityState={{ disabled, busy: !!activeLabel }}
    >
      {activeLabel ? <ActivityIndicator size="small" color={textStyle.color} /> : null}
      <Text style={textStyle}>{activeLabel ?? label}</Text>
    </Pressable>
  );
}

/**
 * TEK videonun önizlemesi + düğmeleri (web `AiVideoPreviewModal`, C14b §4b-5). Düğmeler yalnız `row`a
 * bağlıdır; ekranda aynı anda başka videonun düğmesi bulunmaz (form bu görünümde kapalıdır).
 * Sohbetten: Galeriye kaydet + Kaydet ve gönder. Profil/ortam görselinden: Galeriye kaydet + Kullan.
 */
export function AiVideoPreview({
  row,
  mode,
  busy,
  phase,
  deleting,
  error,
  modelLabel,
  onSave,
  onPrimary,
  onNew,
  onDelete,
}: Props) {
  const locked = busy || deleting;
  // Hangi düğmeye basıldı: sohbette iki eylem de "Kaydediliyor..." ile başlar, yalnız basılan dönsün.
  const [pressed, setPressed] = useState<'save' | 'primary'>('save');
  const active = phase ? t(`aiVideo.${phase}`) : null;
  const meta = [modelLabel || row.model, t('aiVideo.durationOption', { sec: row.durationS }), row.resolution].join(' · ');
  return (
    <View style={styles.wrap}>
      {row.videoUrl ? <Player key={row.videoUrl} url={row.videoUrl} /> : null}
      <Text style={styles.prompt} selectable={!!row.prompt}>
        {row.prompt || t('aiVideo.fromImage')}
      </Text>
      {row.prompt ? <CopyPrompt text={row.prompt} /> : null}
      <Text style={styles.meta}>{meta}</Text>
      {error ? <Text style={styles.error}>{error}</Text> : null}
      <View style={styles.actions}>
        <ActionButton
          kind="ghost"
          label={t('mobile.media.save')}
          activeLabel={pressed === 'save' ? active : null}
          disabled={locked}
          onPress={() => {
            setPressed('save');
            onSave();
          }}
        />
        <ActionButton
          kind="primary"
          label={t(mode === 'media' ? 'aiVideo.useAsMedia' : 'aiVideo.saveAndSend')}
          activeLabel={pressed === 'primary' ? active : null}
          disabled={locked}
          onPress={() => {
            setPressed('primary');
            onPrimary();
          }}
        />
        <ActionButton kind="ghost" label={t('aiVideo.newOne')} disabled={locked} onPress={onNew} />
        <ActionButton
          kind="danger"
          label={t('aiVideo.delete')}
          activeLabel={deleting ? t('aiVideo.deleting') : null}
          disabled={locked}
          onPress={onDelete}
        />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { gap: 10 },
  video: { width: '100%', aspectRatio: 16 / 9, borderRadius: theme.radius.md, backgroundColor: theme.colors.bgRail },
  prompt: { color: theme.colors.textPrimary, fontSize: theme.fontSize.md },
  meta: { color: theme.colors.textMuted, fontSize: theme.fontSize.xs },
  error: { color: theme.colors.danger, fontSize: theme.fontSize.sm },
  actions: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  btn: {
    flexDirection: 'row',
    gap: 8,
    minHeight: theme.layout.inputMinHeight,
    paddingHorizontal: 16,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: theme.radius.md,
  },
  off: { opacity: 0.5 },
  copy: { alignSelf: 'flex-start' },
  primary: { backgroundColor: theme.colors.accent500 },
  primaryText: { color: theme.colors.textPrimary, fontSize: theme.fontSize.md, fontWeight: '700' },
  ghost: { backgroundColor: theme.colors.bgElevated },
  ghostText: { color: theme.colors.textSecondary, fontSize: theme.fontSize.md, fontWeight: '600' },
  danger: { backgroundColor: theme.colors.dangerSubtle },
  dangerText: { color: theme.colors.danger, fontSize: theme.fontSize.md, fontWeight: '600' },
});
