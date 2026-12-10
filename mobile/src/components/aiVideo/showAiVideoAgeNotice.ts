import { Alert } from 'react-native';
import { t } from '@/i18n';

/** Reşit olmayan kullanıcı yapay zeka girişine dokununca formun yerine çıkan açıklama (hiç istek atılmaz). */
export function showAiVideoAgeNotice(): void {
  Alert.alert(t('aiVideo.title'), t('aiVideo.ageLockedNote'));
}
