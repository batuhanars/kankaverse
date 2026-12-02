# Sprint C84 — Silinen mesajın izi + bildirimin geri çekilmesi + dosyayı Android'le açma

> Tarih: 2026-12-02 · Sahip kararları: 2026-12-02 (bu oturum) · Tahmin: Aşama 1 ~yarım gün, Aşama 2 ~yarım gün + cihaz turu

## 0. Sahip kararları

1. **Herkesten sil = iz kalır.** DM ve grup DM'de silinen mesajın yerinde iki tarafta da "Bu mesaj silindi" yazar.
2. **"Benden sil" normal mesajda YOK.** Rev.1 (2026-12-02, sahip): yalnız **"Bu mesaj silindi" izleri** kişi başı kaldırılabilir (WhatsApp davranışı, §1.4).
3. **DM listesinde silinen son mesaj "Bu mesaj silindi" diye görünür.** Bir önceki mesajı aramaya gerek yok.
4. **Masaüstü/web de aynı davranışı alır** (masaüstü web'i yükler; tek uygulama, tek iş).
5. **Ortam kanallarında davranış DEĞİŞMEZ:** mesaj tamamen kaybolur (moderatörün sildiği spam iz bırakmasın).
6. `expo-intent-launcher` eklenmesi onaylandı (Aşama 2).

## 1. Aşama 1 — iz (api + web + mobil JS, AAB gerekmez)

### 1.1 API

- `MessageDto`'ya yeni alan: `deleted?: true` (yalnız silinmişse; aksi hâlde alan YOK — `editedAfterLeave` deseni).
- Silinmiş mesajın DTO'su **gövdesizdir:** `content: ''`, `attachments: []`, `reactions: []`, `embeds: null`,
  `mentions: []`, `mentionsEveryone: false`, `mentionRoles: []`, `replyTo: null`, `replyToId: null`, `pinnedAt: null`,
  `encrypted`/`ciphertext`/`frankingTag` **YOK**. Yazar ve `createdAt` kalır.
  🔴 Kayıt DB'de durur (yumuşak silme aynen); iz yalnız DTO'nun gövdesiz hâlidir. İçerik hiçbir yoldan istemciye gitmez.
- `GET /channels/:id/messages`: kanal DM/GROUP_DM ise (`guildId === null`) silinmişler de döner (iz olarak).
  Ortam kanalında `deletedAt: null` süzgeci kalır.
- DM listesi (`GET /dm`) son mesajı silinmişleri de sayar; silinmişse `lastMessage` = `{ id, content: '', deleted: true, createdAt, ... }`
  (önizleme metni yok, `encrypted` yok).
- `DELETE /channels/:id/messages/:messageId`: istek aynı; yanıt `null` yerine `{ tombstone: boolean }` (istemci yerel listeyi buna göre günceller, eski istemci yanıtı okumuyor). Yayın:
  - `message.deleted` payload'una `tombstone: boolean` eklenir (DM/GROUP_DM'de `true`, ortamda `false`).
  - DM/GROUP_DM'de ek olarak her üyenin kendi odasına `dm.message.deleted` `{ channelId, messageId }` (liste sohbet
    açık değilken de güncellensin; bugünkü kusur buydu).
- Silinmiş mesaja yanıt/tepki/düzenleme/sabitleme bugün olduğu gibi 404 (`requireLiveMessage` vb. değişmez).
- Arama, sabitlenenler, bildirimler silinmişleri bugünkü gibi dışarıda tutar.

### 1.2 İstemciler (web + mobil, aynı kural)

- `message.deleted`: `tombstone === true` → mesaj listede kalır, gövdesiz iz hâline çevrilir (`deleted: true`).
  Değilse (ortam ya da eski sunucu) bugünkü gibi listeden çıkar. Yerel E2EE düz kaydı her durumda unutulur (bugünkü gibi).
- `dm.message.deleted`: listedeki `lastMessage.id === messageId` ise son mesaj `deleted: true` + boş içerik olur.
  Okunmamış sayısına dokunulmaz.
- İz çizimi: balonun içinde soluk/italik "Bu mesaj silindi" (i18n `message.deleted`). Menü, tepki, yanıtla, seçim,
  uzun basış, kaydırarak yanıtla **YOK**. Okundu tikleri çizilmez.
- DM listesi önizlemesi: `deleted` → "Bu mesaj silindi".
- İz şifreli önizleme/çözme yollarına girmez (`encrypted` yok).

### 1.3 Bilinen sınır

Play'deki eski mobil sürümler izi boş balon olarak görür (alanı tanımıyorlar). Kullanıcı sayısı küçük, güncellemeyle kapanır; kabul edildi.

### 1.4 Rev.1 — izi kendinden silme

- Amaç: "Bu mesaj silindi" kalabalığını sevmeyen kullanıcı izi kendi ekranından kaldırır; karşı tarafta iz durur (o da isterse kendinden siler).
- Şema: `HiddenMessageTrace(userId, messageId)` (PK ikisi, iki ucu da Cascade). Migration `hidden_message_trace`.
- `DELETE /channels/:id/messages/:messageId/trace` → `null`. Yalnız DM/grup DM ve yalnız silinmiş mesaj; aksi 404 `MESSAGE_NOT_FOUND`. Tekrar çağrı zararsız.
- Yayın: yalnız çağıranın kendi odasına `message.trace.hidden` `{ channelId, messageId }` (öbür cihazlarım).
- Geçmiş (`GET /channels/:id/messages`) ve DM listesi son mesajı, kişinin kaldırdığı izleri dışlar (liste bir öncekini gösterir).
- İstemci: iz seçilebilir (mobil uzun basış, web sağ tık / seçim). İz seçiliyse yalnız Sil kalır, adı "Benden sil", onay "Bu satır senden silinsin mi?". Karışık seçimde canlı mesaj normal silinir, iz kendinden kaldırılır.

## 2. Aşama 2 — yerel (yeni AAB)

### 2.1 Bildirimin geri çekilmesi

- Silmede sunucu, DM/GROUP_DM üyelerinden **mesajın yazarı dışındakilere** (yazara bildirim hiç gitmemişti) veri-yalnız
  v2 push gönderir: `{ v: 2, kind: 'message_deleted', conversationId, messageId }`, ttl 1 gün. Anahtar `conversationId`
  (`channelId` expo-notifications'ta Android kanalı sayılır). İçerik yok. Yalnız v2 tokenlar (bayrak + izin listesi);
  v1 cihazın bildirimini FCM çizdiği için satır bazında geri çekilemez, onlara gitmez.
- Mobil: `KvFirebaseMessagingService` bunu **JS'i başlatmadan** işler (C72 dersi, düşük bellek): `ConversationNotifier.removeMessage`
  satırı (`kv_msg_id`) çıkarır, sessiz yeniden kurar; başka satır kalmazsa bildirimi kapatır. Ağ/oturum YOK (MIUI kuralı).
- Yarış: silme push'u, şifre çözme penceresinde bekleyen asıl bildirimden önce gelebilir → son 64 silinen kimlik süreçte
  tutulur, `show()` bu kimlikteki mesajı hiç çizmez.
- Eski uygulama sürümü bu türü tanımaz, yok sayar (JS işleyici yalnız `message`/`read`/arama türlerine bakıyor).
- Cihazda doğrulama: MIUI, uygulama kapalıyken + arka plandayken; tek satırlı ve çok satırlı bildirim.

### 2.2 Dosyayı Android'le açma

- Dosyaya dokununca: sunucudan adres → `expo-file-system` ile önbelleğe indir → `expo-intent-launcher` ile
  `ACTION_VIEW` (content URI, MIME türü, okuma izni bayrağı). Android "Birlikte aç" panelini kendisi gösterir.
- Açabilecek uygulama yoksa Türkçe hata mesajı (i18n `mobile.attachment.noApp`), indirme düşerse `mobile.attachment.downloadFailed`.
  Tarayıcı sekmesi yolu kaldırılır (D36 bu yolda kapanır).
- Önbellek: ek başına `kv-open-<id>/<gerçek ad>`; ekler değişmez, varsa yeniden indirilmez. Adres yine her açılışta
  sunucudan alınır (kapı her seferinde denetlenir, önbellek kapıyı atlamaz).
- Erişim kontrolü değişmez: adres yine `GET /attachments/:id`'den.

## 3. DoD

- [ ] api: birim testleri (DTO gövdesizliği, DM'de iz döner / ortamda dönmez, yayın payload'ları) + `tsc -p tsconfig.build.json`
- [ ] web: `vue-tsc -b` (bilinen 6), dokunulan dosyalarda eslint, `vite build`
- [ ] mobil: `npm run typecheck`, `npm run lint`
- [ ] Sahip turu (Aşama 1): web↔mobil DM'de sil → iki tarafta iz, liste önizlemesi canlı değişir, sayfa yenileyince iz kalır; ortam kanalında mesaj tamamen gider
- [ ] Sahip turu (Aşama 2): bildirim düştükten sonra sil → bildirim kaybolur; PDF → "Birlikte aç" paneli
