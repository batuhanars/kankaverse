# Sprint C85 — Hedefsiz güvenlik bildirimi (Play Çocuk Güvenliği Standartları) — 2026-12-03

> Durum: AKTİF. api + mobil + web (moderasyon kuyruğu). R7: şikâyet DTO'su ve servisi T&S karar
> kodudur, sahip satır satır onaylamadan deploy edilmez.

## 0. Neden

Play Console 2026-12-03: "Çocuk Güvenliği Standartları Politikası ihlali, uygulama içi geri bildirim
mekanizması". Console beyanı eksiksiz (standartlar adresi, iletişim, iki onay kutusu işaretli). Eksik olan
uygulamanın kendisi: mobilde şikâyet yalnız bir HEDEFE bağlı (mesaj, kullanıcı, DM, ortam menüsü). Mesajı ve
DM'i olmayan yeni bir hesap (inceleyici) şikâyet yolunu hiç görmez. Sunucu da hedefsiz şikâyet kabul etmiyor.

Çözüm: herkesin her zaman görebildiği, hedef gerektirmeyen bir "Güvenlik endişesi bildir" girişi. Bildirim
mevcut moderasyon kuyruğuna düşer. Gerçek kullanıcı için de gerekli: istismar şüphesi her zaman tek bir
mesaja bağlanamaz.

## 1. api

### 1.1 Şema
- `enum ReportTarget` + `GENERAL`. Migration: `ALTER TYPE "ReportTarget" ADD VALUE 'GENERAL';`
- Başka şema değişikliği yok. `Report.targetId` zorunlu sütun olarak kalır (aşağıya bak).

### 1.2 `POST /reports` (uç ve yanıt aynı: `{ id }`, 5/60 sn sınırı aynı)
- `targetType: GENERAL` gelince:
  - `targetId` **istenmez** (gelirse yok sayılır). Sunucu `targetId = reporterId` yazar: sütun boş
    kalamıyor, ve moderatörün geri dönebileceği tek kişi bildirendir. Bu bir HEDEF DEĞİLDİR.
  - `description` **zorunlu**, kırpılmış hâli en az 10 karakter (`REPORT_GENERAL_DESCRIPTION_MIN`), en çok 500.
    Hedefsiz bir bildirimde açıklama tek bilgidir.
  - Kanıt (`evidence`) yok sayılır.
  - Öncelik mevcut `calcPriority` ile (CSAM / MINOR_SAFETY → 100). Değişmez.
  - `contextSnapshot`: `{ targetType, targetId, reason, reportedAt }` (mevcut minimal şekil).
- Diğer hedeflerde davranış AYNI (`targetId` zorunlu).

### 1.3 Moderasyon (değişmez, yalnız teyit)
- `targetUserOf`: GENERAL → `null`. Yani bildirene hiçbir aksiyon yanlışlıkla bağlanmaz; moderatör
  yalnız "Kapat (ihlal yok)" ya da açıklamadaki kişiye elle aksiyon uygular.
- Şikâyet sayısına dayalı otomatik işlem yalnız `voice.service` EMERGENCY + CHANNEL; GENERAL'den etkilenmez.

## 2. mobil

- "Ben" sekmesine sabit satır: **Güvenlik endişesi bildir** (`report.generalEntry`). Giriş yapmış her
  kullanıcı görür, menü gömülü değil.
- Mevcut `ReportSheet` genel kipte açılır (`openReport({ targetType: 'GENERAL' })`): başlık/açıklama
  genel metinlerle, sebep listesi aynı, açıklama zorunlu (10 karakterden kısa iken Gönder kapalı).
  Ayrı ekran yazılmaz.
- Açıklama metni 112'yi anar: acil tehlike uygulama bildirimiyle beklenmez.

## 3. web

- Moderasyon kuyruğu: `moderation.targetType.GENERAL` etiketi; GENERAL satırında "Hedef ID" yerine
  "Bildiren" etiketi.
- Web'e kullanıcı girişi bu sprintte YOK (Play şartı Android). Borç: web ayarlarına aynı giriş
  (bkz. PLAN.md borç tablosu).

## 4. i18n (web `tr.json`, mobil oradan üretir)

`report.generalEntry`, `report.generalTitle`, `report.generalSubtitle`, `report.generalDescriptionLabel`,
`report.generalDescriptionPlaceholder`, `report.generalDescriptionHint`, `moderation.targetType.GENERAL`,
`moderation.reporterId`.

## 5. DoD

- api: DTO testi (GENERAL'de targetId'siz geçer, açıklamasız/kısa açıklamayla 400), servis testi
  (GENERAL'de targetId = bildiren, kanıt yok, mesaj sorgusu yok); `jest` + `tsc -p tsconfig.build.json`;
  `prisma migrate status` temiz.
- web: `vue-tsc -b` (yalnız bilinen 6 hata), dokunulan dosyalarda eslint, `vite build`.
- mobil: typecheck + lint; AAB 107 (Play'e henüz yüklenmedi, kod boşta).
- Sahip: R7 diff onayı → deploy → telefonda Ben → Güvenlik endişesi bildir → kuyrukta görünüyor.
- Play: 107 yüklenir, Çocuk Güvenliği sorununa "uygulama içi mekanizma: Ben sekmesi → Güvenlik endişesi
  bildir" notuyla incelemeye gönderilir.
