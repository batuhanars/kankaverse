import { useEffect, useRef, useState } from 'react';
import { ActivityIndicator, PanResponder, StyleSheet, Text, View } from 'react-native';
import type { GestureType } from 'react-native-gesture-handler';
import { Ionicons } from '@expo/vector-icons';
import { useAudioPlayer, useAudioPlayerStatus } from 'expo-audio';
import { MediaPressable } from './MediaPressable';
import { attachmentsApi } from '@/api/attachments';
import { extractErrorMessage } from '@/api/errors';
import type { AttachmentDto } from '@/api/messages';
import { useVoicePlaybackStore } from '@/stores/voicePlayback';
import { useCallAudioBusy } from '@/hooks/useCallAudioBusy';
import { formatClock } from '@/utils/formatClock';
import { t } from '@/i18n';
import { theme } from '@/theme';

/**
 * Yüklenen ses DOSYASI (müzik, kayıt) oynatıcısı; sesli mesajdan (`VoicePlayer`, dalga formlu) ayrı
 * görünüm: [▶] [ilerleme çubuğu, altında geçen/toplam süre] [Kor daire içinde kulaklık].
 *
 * Aynı anda tek ses kuralına katılır (`claim`), ama sesli mesaj sırasına girmez: bitince sıradakine
 * geçmez (sıra yalnız sesli mesajları tutar, `MessageScreen`). Adres GEÇ alınır (300 sn ömür).
 */
export function AudioFilePlayer({
  attachment,
  isMine,
  doubleTap,
}: {
  attachment: AttachmentDto;
  isMine: boolean;
  doubleTap?: GestureType;
}) {
  const player = useAudioPlayer(null);
  const status = useAudioPlayerStatus(player);
  const { inCall, ringing } = useCallAudioBusy();

  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [scrub, setScrub] = useState<number | null>(null);
  const sourceSet = useRef(false);
  const trackWidth = useRef(0);

  const accent = isMine ? theme.colors.textPrimary : theme.colors.accent500;
  const totalMs = attachment.durationMs ?? (status.duration > 0 ? Math.round(status.duration * 1000) : 0);
  const playing = status.playing;
  const fraction = scrub ?? (totalMs > 0 ? Math.min(1, (status.currentTime * 1000) / totalMs) : 0);

  const myId = attachment.id;
  const currentId = useVoicePlaybackStore((st) => st.currentId);

  useEffect(() => {
    if (playing && currentId !== myId) player.pause();
  }, [playing, currentId, myId, player]);

  // Bitişte önce duraklat (Android "çal" durumunda kalıyor), sonra başa sar; sıradakine geçilmez.
  useEffect(() => {
    if (!status.didJustFinish) return;
    player.pause();
    void player.seekTo(0).catch(() => {});
  }, [status.didJustFinish, player]);

  useEffect(() => {
    if ((inCall || ringing) && playing) player.pause();
  }, [inCall, ringing, playing, player]);

  useEffect(() => {
    return () => {
      try {
        player.pause();
      } catch {
        // bileşen sökülüyor
      }
    };
  }, [player]);

  async function ensureSource(): Promise<boolean> {
    if (sourceSet.current) return true;
    setLoading(true);
    setError('');
    try {
      const { url } = await attachmentsApi.getUrl(attachment.id);
      player.replace({ uri: url });
      sourceSet.current = true;
      return true;
    } catch (e) {
      setError(extractErrorMessage(e));
      return false;
    } finally {
      setLoading(false);
    }
  }

  async function togglePlay() {
    if (loading) return;
    if (playing) {
      player.pause();
      return;
    }
    if (inCall || ringing) return;
    useVoicePlaybackStore.getState().claim(myId);
    if (!(await ensureSource())) return;
    if (status.duration > 0 && status.currentTime >= status.duration - 0.05) {
      await player.seekTo(0).catch(() => {});
    }
    if (useVoicePlaybackStore.getState().currentId !== myId) return;
    player.play();
  }

  async function seekToFraction(f: number) {
    if (!(await ensureSource()) || totalMs <= 0) return;
    await player.seekTo((f * totalMs) / 1000).catch(() => {});
  }

  const fractionAt = (x: number) =>
    trackWidth.current > 0 ? Math.max(0, Math.min(1, x / trackWidth.current)) : 0;

  const pan = useRef(
    PanResponder.create({
      onStartShouldSetPanResponder: () => true,
      onMoveShouldSetPanResponder: () => true,
      onPanResponderTerminationRequest: () => false,
      onPanResponderGrant: (e) => setScrub(fractionAt(e.nativeEvent.locationX)),
      onPanResponderMove: (e) => setScrub(fractionAt(e.nativeEvent.locationX)),
      onPanResponderRelease: (e) => {
        const f = fractionAt(e.nativeEvent.locationX);
        setScrub(null);
        void seekToFraction(f);
      },
      onPanResponderTerminate: () => setScrub(null),
    }),
  ).current;

  const elapsedMs = scrub !== null ? scrub * totalMs : Math.round(status.currentTime * 1000);
  const percent = `${fraction * 100}%` as const;

  return (
    <View>
      <View style={styles.row} accessibilityLabel={attachment.filename}>
        <MediaPressable
          doubleTap={doubleTap}
          onPress={() => void togglePlay()}
          hitSlop={6}
          accessibilityRole="button"
          accessibilityLabel={playing ? t('mobile.voice.pause') : t('mobile.voice.play')}
          style={styles.playButton}
        >
          {loading ? (
            <ActivityIndicator size="small" color={theme.colors.textPrimary} />
          ) : (
            <Ionicons name={playing ? 'pause' : 'play'} size={22} color={theme.colors.textPrimary} />
          )}
        </MediaPressable>

        <View style={styles.main}>
          <View
            style={styles.trackHit}
            onLayout={(e) => {
              trackWidth.current = e.nativeEvent.layout.width;
            }}
            accessibilityRole="adjustable"
            accessibilityLabel={t('mobile.voice.seek')}
            {...pan.panHandlers}
          >
            <View style={[styles.track, isMine && styles.trackMine]} />
            <View style={[styles.trackFill, { width: percent, backgroundColor: accent }]} />
            <View style={[styles.thumb, { left: percent, backgroundColor: accent }]} />
          </View>
          <View style={styles.times}>
            <Text style={[styles.time, isMine && styles.timeMine]}>{formatClock(elapsedMs)}</Text>
            <Text style={[styles.time, isMine && styles.timeMine]}>{totalMs > 0 ? formatClock(totalMs) : ''}</Text>
          </View>
        </View>

        <View style={[styles.badge, isMine && styles.badgeMine]}>
          <Ionicons name="headset" size={22} color={isMine ? theme.colors.bubbleOwn : theme.colors.textPrimary} />
        </View>
      </View>
      {error ? <Text style={[styles.error, isMine && styles.errorMine]}>{error}</Text> : null}
    </View>
  );
}

const THUMB = 12;

const styles = StyleSheet.create({
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    width: 270,
    maxWidth: '100%',
    paddingVertical: 4,
    paddingHorizontal: 2,
  },
  playButton: {
    width: 32,
    height: 32,
    alignItems: 'center',
    justifyContent: 'center',
  },
  main: {
    flex: 1,
    minWidth: 0,
  },
  // Dokunma alanı çizgiden yüksek; çizgi ortada.
  trackHit: {
    height: 22,
    justifyContent: 'center',
  },
  track: {
    height: 3,
    borderRadius: 2,
    backgroundColor: theme.colors.borderStrong,
  },
  trackMine: {
    backgroundColor: theme.colors.textSecondary,
  },
  trackFill: {
    position: 'absolute',
    left: 0,
    height: 3,
    borderRadius: 2,
  },
  thumb: {
    position: 'absolute',
    width: THUMB,
    height: THUMB,
    borderRadius: THUMB / 2,
    marginLeft: -THUMB / 2,
  },
  times: {
    flexDirection: 'row',
    justifyContent: 'space-between',
  },
  time: {
    color: theme.colors.textSecondary,
    fontSize: theme.fontSize.xs,
    fontVariant: ['tabular-nums'],
  },
  timeMine: {
    color: theme.colors.textBody,
  },
  badge: {
    width: 44,
    height: 44,
    borderRadius: 22,
    backgroundColor: theme.colors.accent500,
    alignItems: 'center',
    justifyContent: 'center',
  },
  // Kendi baloncuğumda Kor daire zeminden ayrışmıyor: beyaz daire, baloncuk renginde ikon (VoicePlayer ile aynı).
  badgeMine: {
    backgroundColor: theme.colors.textPrimary,
  },
  error: {
    color: theme.colors.danger,
    fontSize: theme.fontSize.xs,
    paddingHorizontal: 4,
    paddingBottom: 2,
  },
  errorMine: {
    color: theme.colors.textPrimary,
  },
});
