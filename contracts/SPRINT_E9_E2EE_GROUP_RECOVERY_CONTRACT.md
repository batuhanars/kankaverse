# SPRINT E9: Şifreli sohbet kilitlenmesin (yeni cihaz zamanında eklensin, ölü grup yeniden kurulsun)

> Durum: **ONAYLI (2026-12-31, sahip; §9 önerileri kabul).** Adım 1 geliştiriliyor. Kapsam: api + `shared/e2ee-client` + web + mobile. Çekirdek (`e2ee-core`) ve native değişmez.
> 🔴 **R7 bölgesi, tamamı.** Dev commit ETMEZ; diff sahibe satır satır sunulur. **Hedef: 11 Şubat 2027'den önce canlıda** (şifreleme videosu o gün yayında).
> Kapattığı borç: D124. Dokunduğu borç: D110 (§7).

## §0 Bulgu ve kök neden (2026-12-31, canlı veriyle)
Sahip, Batuhan ile bthnarsln arasında iki taraftan da mesaj atamadı: "Sohbet şifreleniyor, birkaç saniye sonra tekrar dene."

**Canlı kayıt (salt okunur sorgu):** grup 2026-11-10'da kurulmuş, epoch 65. Son commit 2026-12-02. Bugün kullanılan 5 cihazın (Batuhan: telefon 12-03, web 12-04 ve 12-25; bthnarsln: web 12-03 ve 12-31) hiçbirine Welcome üretilmemiş. İptal edilmemiş iki üye cihaz kalmış, ikisi de Android'in eski kaydı; en son 12-02 ve 12-03'te görülmüş. Uygulama telefona 12-03 20:28'de yeniden kurulmuş.

**İki ayrı hata üst üste biniyor:**
1. **Yeni cihaz haberi çoğu cihaza ulaşmıyor (sebep).** `E2eeNotifyService.devicesChanged` ve `deviceChangedInChannel` yalnız `room:<channelId>` odasına yayıyor. Bu odaya soket `channel:join` ile, yani sohbet ekranı açılınca giriyor. Sohbeti o an açık olmayan üye cihaz haberi duymaz, yeni cihazı eklemez. Aynı eksik `e2ee:commit` için E8 §9'da bulunup düzeltildi, burada kaldı. Kaçan olayı sonradan yakalayan bir yol da yok: üyelik farkı yalnız sohbet açılınca kapanıyor.
2. **Ölü grubun kurtarma yolu yok (sonuç).** Yeni cihazı yalnız gruptaki bir cihaz ekleyebilir. Üye cihazların hepsi devreden çıkınca `groupForSend` sonsuza dek `GroupNotReadyError` verir. `E2eeGroup` hiçbir akışta yenilenmiyor.

Başka sohbetlerin çalışması bununla çelişmez: orada karşı tarafın gruptaki cihazı sohbeti açınca ekleme yapılıyor.

**Kanıt durumu:** 2. madde canlı kayıtla kesin. 1. madde kod okumasıyla kesin, bu sohbetteki payı olası (12-03'te görülen üye cihaz, o gün kaydolan bthnarsln web cihazını eklememiş). §6.1'deki test önce kırmızı yazılır.

## §1 Karar: External Commit değil, grubu yeniden kurma
D124'ün ilk yönü MLS dış katılımdı (External Commit). `ts-mls` 2.0.0-rc.16 destekliyor (`joinGroupExternal`), yine de seçilmedi:

| | Dış katılım | Yeniden kurma (seçilen) |
|---|---|---|
| Bugün kilitli sohbetler | **Kurtaramaz**: GroupInfo'yu bir üye önceden bırakmış olmalı | Kurtarır |
| Yeni kripto yolu | Var: üyesiz commit, her epoch'ta GroupInfo yükleme | Yok: `createGroup` + Welcome, bugünkü yol |
| İstemci hazırlığı | Yeni | `groupId` uyuşmazlığı kuralı var (E1 §6.4), testleri geçiyor |
| Eski sürüm istemci | Dış commit'i ayrıca sınanmalı | Yeni grubu bayat grup kuralıyla tanır |

Dış katılım ileride istenirse bu sözleşme engel olmaz.

## §2 İlkeler (değişmez)
1. **Şifresize düşme yok.** Bir kez şifreli olan sohbet, kurtarma sırasında da düz mesaj kabul etmez. Eski grup silinip yenisi beklenmez; değişim TEK transaction'dır.
2. **Sunucuya yeni okuma yetkisi yok.** Yeni grubun her yaprağı bugünkü gibi kayıt listesine karşı bayt bayt doğrulanır (E1 §3.3), kimlik imzası gözlemi sürer (E7).
3. **Sessiz cihaz ekleme yok.** Yeniden kurulumda, önceki grupta olmayan cihazlar için "yeni cihaz" / "doğrulanmamış cihaz" satırı bugünkü kuralla çıkar. Yeniden kurma bu satırı atlatmanın yolu olamaz.
4. **Okunmamış mesaj kaybolmaz.** Eski grubu hâlâ elinde tutan cihaz, eski gruptan gelen mesajları çözmeye devam eder.
5. **Yeni cihaz eskiyi göremez.** Yeniden kurma geçmişi açmaz; geçmiş yalnız yedek (E5a) ya da aktarımla (E5b) gelir.
6. **Önce canlı üye, sonra yeniden kurma.** Yeniden kurma son çaredir.

## §3 Adım 1: yeni cihaz haberi herkese ulaşsın (küçük, önce ve ayrı çıkar)
**api**
- `devicesChanged` ve `deviceChangedInChannel`, `commit` gibi `emitToRoomAndUsers` kullanır: kanal odası + şimdiki üyelerin kişisel odaları. Yük aynı kalır (`channelId`, `userId`). Eski üye almaz.
- `GET /e2ee/channels/needs-sync`: çağıran cihazın üyesi olduğu, etkin ve paketi olan en az bir cihazın eksik kaldığı kanalların kimlikleri (en çok 50). "Üye" = grubu kuran ya da güncel nesilde Welcome'ı teslim alınmış, iptal edilmemiş cihaz.

**istemci (ortak motor)**
- Motor açılınca ve soket yeniden bağlanınca `needs-sync` okunur, kanallar sırayla `syncChannel` ile eşitlenir. Bir kanalın hatası diğerini durdurmaz (C77 ilkesi).
- **Yığılma önlemi:** olayı artık birçok cihaz aynı anda alır. Ekleme yapmadan önce 0-3 sn rastgele beklenir, durum tazelenir, fark kapanmışsa hiçbir şey yapılmaz. Gönderim yolu beklemez.
- 🔴 **Sıra kuralı korunur:** senkron, çözülmemiş mesajı okunamaz hale getirmemeli (`openChannel` notu: önce mesaj, sonra commit). Arka plan senkronu yalnız **ekleme** yapar; çıkarma gerekiyorsa o kanal bugünkü gibi sohbet açılışına ya da gönderim kapısına kalır.

## §4 Adım 2: ölü grubu yeniden kurma
### §4.1 Şema (migration, veri silmez)
- `E2eeGroup.generation Int @default(1)`; `E2eeHandshake.generation Int @default(1)`; `E2eeWelcome.generation Int @default(1)`.
- `E2eeHandshake` tekilliği `[channelId, epoch]` yerine `[channelId, generation, epoch]`. Eski neslin commit'leri SİLİNMEZ (ilke 4: geride kalan üye onları işleyerek eski mesajı çözer).
- `E2eeJoinRequest`: `channelId`, `deviceId`, `generation`, `createdAt`; tekil `[channelId, deviceId, generation]`.

### §4.2 Akış
1. Cihaz gönderirken ya da sohbeti açarken grupta değilse ve bekleyen Welcome yoksa: `POST /e2ee/channels/:id/join-request`. Sunucu kaydı yazar, üyelere `e2ee:devices-changed` yayar.
2. Gruptaki çevrimiçi cihaz varsa §3 ile ekler, Welcome gelir. **Beklenen normal yol budur.**
3. **20 sn** içinde Welcome gelmezse cihaz yeni grubu kurar: `POST /e2ee/channels/:id/rebuild`. Gövde `createGroup` ile aynı + `expectedGroupId`, `expectedEpoch`.
4. Diğer cihazlar `e2ee:welcome` alır, `groupId` farkını görür, yeni gruba katılır.

### §4.3 Sunucu kapısı (hepsi sağlanmazsa 409 `E2EE_REBUILD_NOT_ALLOWED`)
- Çağıran şimdiki kanal üyesi, cihazı etkin; güncel nesilde **üye değil** ve bekleyen Welcome'ı yok.
- Katılma isteği en az 20 sn, en çok 10 dk önce açılmış.
- `expectedGroupId` + `expectedEpoch` güncel. Arada biri commit attıysa 409 `E2EE_EPOCH_CONFLICT`: grup canlıdır, istemci 1. adıma döner.
- Uygunluk `createGroup` ile aynı (1-1'de iki tarafın da etkin cihazı).
- Sınır: kanal başına saatte 3, kullanıcı başına günde 20 (429).
- Tek transaction: `updateMany where channelId + groupId + epoch` ile yeni `groupId`, `epoch = 1`, `generation + 1`; yeni handshake ve Welcome'lar; kanalın eski nesle ait teslim edilmemiş Welcome'ları ve katılma istekleri silinir. 0 satır güncellenirse tümü geri alınır.
- Denetim kaydı: `e2ee.group.rebuild` (kanal, cihaz, eski/yeni nesil; içerik yok).

### §4.4 İstemci
- `dropStaleGroup` nesil değişiminde grubu SİLMEZ, **arşive** taşır: `archivedGroup:<channelId>:<groupId>`. Arşivle yalnız mesaj çözülür; şifreleme, commit üretme ve arama anahtarı türetme yasak. Kanal başına en çok 2 arşiv, 30 gün.
- Çözmede grup, mesajın MLS başlığındaki `groupId` ile seçilir (güncel ya da arşiv). Arşivdeki grup geride kaldıysa `GET commits?generation=` ile yalnız eski neslin commit'leri işlenir.
- E1 §6.4 geri alma yolu (sunucu `encrypted: false`) aynen kalır.
- Cihaz satırları, önceki grubun son bilinen yapraklarıyla karşılaştırılarak üretilir (ilke 3).
- 🔴 **Aramalar (E8):** anahtar bugün `epoch` ile eşleniyor, yeni grupta epoch 1'e döner. Karşılaştırma ve önbellek `generation + epoch` ile yapılır; token cevabına `e2eeGeneration` eklenir.
- Bildirimde çözme ve hızlı cevap (E3): yalnız güncel grup. Bayat grupla hızlı cevap sunucuda reddedilir, mesaj kaybolmadan uygulamada gönderilir.

### §4.5 Kullanıcının gördüğü
- Beklerken: "Sohbetin şifresi hazırlanıyor…" Yazdığı mesaj kutuda ya da gönderiliyor durumunda kalır, hazır olunca **kendiliğinden gider**.
- Karşı tarafın etkin cihazı yoksa: "Mesajın, {ad} Kankaverse'i açınca gönderilebilecek." Bugünkü "birkaç saniye sonra tekrar dene" kalkar; doğru olmadığı durumda söylenmez.
- Yeniden kurulunca ek bant yok, yalnız bugünkü cihaz satırları.

### §4.6 Bayrak ve uyum
- `E2EE_REBUILD` (varsayılan kapalı) + `E2EE_REBUILD_USER_IDS`. Kapalıyken davranış bugünkü gibidir. Kapatmak geri almadır: kurulmuş yeni gruplar çalışmaya devam eder.
- `commits` ucu `generation` verilmezse günceli döner. Eski istemci yeni grubu E1 §6.4 kuralıyla tanır ve katılır; yalnız eski gruptaki **henüz çözülmemiş** mesajlarını okuyamaz. O yüzden bayrak herkese, yeni sürüm yaygınlaşınca açılır.

## §5 Güvenlik değerlendirmesi (R7 incelemesinin soruları)
| Soru | Cevap |
|---|---|
| Sunucu kurtarma bahanesiyle kendi cihazını sokabilir mi? | Bugünkünden fazla yetkisi olmaz: cihaz listesini zaten sunucu bildiriyor. Kimlik imzası olmayan cihaz satır olarak görünür (E7). |
| Hesabı ele geçiren biri eski mesajları okur mu? | Hayır, yeni grup eskinin anahtarını taşımaz. Yeni mesajları bugün de okuyabilirdi; satır yine çıkar. |
| Kötü niyetli üye sürekli yeniden kurar mı? | Kapı, saatlik sınır ve denetim kaydı. Zaten üye olan cihaz yeniden kuramaz. |
| Çıkarılmış üye geri girebilir mi? | Hayır, şimdiki üyelik şart; yeni grup yalnız şimdiki üyelerin etkin cihazlarıyla kurulur. |

## §6 Testler (önce kırmızı)
1. **Motor/api:** sohbet ekranı kapalı üye cihaz `devices-changed` alır ve yeni cihazı ekler. Bugün başarısız olmalı.
2. Üye cihaz kapalıyken yeni cihaz gelir; üye açılınca `needs-sync` ile ekler, sohbet açılmadan.
3. **Bu olayın aynısı:** A1-B1 yazışır, ikisi de kaybolur, A2 ve B2 gelir. A2 yazar: bekler, yeniden kurar, mesaj gider, B2 çözer, B2 cevaplar.
4. A2 ve B2 aynı anda yeniden kurar: biri kazanır, diğeri Welcome ile katılır, iki mesaj da gider.
5. 20 sn içinde canlı üye eklerse yeniden kurulmaz; arada commit gelirse 409.
6. B1 yalnız çevrimdışıydı, eski gruptan okunmamış mesajı ve işlenmemiş commit'i var: açılınca eski mesajı da yenisini de çözer.
7. Yeniden kurmada yeni cihaz satırı çıkar; kimlik imzasızsa "doğrulanmamış cihaz".
8. Üye olmayan, çıkarılmış, iptal cihaz, erken istek, yanlış `expectedGroupId`, sınır aşımı: hepsi reddedilir. Transaction ortasında hata: eski grup yerinde.
9. Kurtarma boyunca düz mesaj 409 alır.
10. Yeniden kurulumdan sonra arama: anahtar iki tarafta aynı, eski neslin anahtarı kullanılmaz.
11. Aynı anda 6 üye cihaz haberi alır: tek ekleme commit'i yeter, sohbet kilitlenmez.
12. Grup DM (3 kullanıcı) için 3, 4 ve 6 tekrarlanır. Hepsi iki sağlayıcıyla (web, pure).

Ek: `tsc`, jest (DB'li spec'ler dahil), vitest, web build, mobile typecheck + eslint.

## §7 Kapsam dışı
- İşlenemeyen tek commit (D110): yeniden kurma ona da zemin hazırlar ama üye cihaz bu kapıdan geçemez; ayrı ele alınır.
- Eski mesajları yeni cihazda açmak (E5a/E5b'nin işi). Dış katılım.

## §8 Sıra ve çıkış
1. **Adım 1** (§3) + test 1, 2, 11 → R7 incelemesi → canlı. Yeni kilitlenmeleri azaltır, mevcutları açmaz.
2. **Adım 2 api** (§4.1-4.3) → R7 incelemesi. Migration'dan önce veritabanı yedeği.
3. **Adım 2 istemci** (§4.4-4.5) → R7 incelemesi → yeni Android sürümü + web.
4. Bayrak yalnız sahip ve test hesaplarına. **Canlı kabul testi Batuhan-bthnarsln sohbetidir: elle silinmez, düzeltme onu kendisi açmalı.**
5. En az 1 hafta gözlem, sonra herkese.

**Ölçüm (öncesi/sonrası, salt okunur, yalnız sayı):** etkin cihazlarından hiçbiri güncel grupta olmayan şifreli sohbet sayısı. Hedef: bayrak herkese açıldıktan sonra, kullanılmaya çalışılan sohbetlerde 0.

**Sahip cihaz turu:** (1) iki hesapta da uygulamayı silip kur, yaz: mesaj en geç 30 sn içinde gider. (2) Bir taraf eski cihazıyla çevrimiçi: yeniden kurulmadan birkaç saniyede eklenir. (3) Uçak modundaki telefona mesaj at, diğer cihazları değiştir, telefonu aç: eski ve yeni mesaj okunur. (4) Yeniden kurulumdan sonra sesli arama. (5) Güvenlik kodu ekranı açılır.

## §9 Sahibin kararı gereken noktalar (PM önerisi yazılı)
1. **Bekleme süresi 20 sn.** Kısası canlı üyeye fırsat vermez, uzunu kullanıcıyı bekletir.
2. **Mesaj kendiliğinden gitsin.** Kullanıcı yeniden basmasın.
3. **Batuhan-bthnarsln sohbeti kabul testine kadar kilitli kalsın.** Elle açarsak düzeltmenin gerçek kanıtını kaybederiz.

## §10 Rev.1 (Adım 1 uygulama kararları)
- **`needs-sync` sınırı 20 (§3'teki 50 değil).** Her kanal en az bir KeyPackage claim'i ister, claim kullanıcı başına 30/dk ile sınırlı. Kalan kanallar sonraki açılışta gelir.
- 🔴 **4 epoch güvenlik sınırı.** `ts-mls` yalnız son 4 epoch'un anahtarını saklar. Açılış eşitlemesi, sohbetin son okunduğu (ya da gruba katılınan/kurulan) epoch'tan itibaren toplam ilerleme 4'ü aşacaksa kanala dokunmaz; sınır açılışlar boyunca birikir. Sohbet açılınca mesajlar önce çözülür, sonra eşitlenir.
- **Arka planda çıkarma da yapılır** (§3'teki "yalnız ekleme" yerine, olağan sıra: önce çıkar, sonra ekle). Yeniden kurulumda çoğunlukla iptal edilmiş eski cihaz da vardır; atlanırsa sohbet kilitli kalır.
- **Rastgele bekleme:** `devices-changed` alan cihaz kilit dışında 0-3 sn bekler, sonra durumu tazeleyip eşitler. `commit` olayı beklemez.
- Canlı soket yolu: `e2ee:commit`, `e2ee:devices-changed`, Welcome sonrası ve açılış eşitlemesi aynı 4 epoch sınırını kullanır (`syncGuarded`). Sınırsız yol yalnız geçmiş okunduktan sonradır (`syncReadChannel`); açık sohbette olay motora geçmişi de verir; aramada anahtar bellekteki kopyadan türetilir.

## §11 Rev.2 (2027-01-01, Adım 2 api kararları)
- 🔴 **Nesil karışması kapatılır (§4'te yoktu).** Yeni grupta epoch 1'e döner; eski nesildeki bir cihazın aynı sayılı commit'i yeni gruba kabul edilirse grup yeniden kilitlenir. Sunucu, MLS iletisinin **düz metin başlığındaki** `group_id`'yi okur (sürüm, tür, `group_id`; şifreli bölüme dokunmaz). `generation > 1` iken commit'in `group_id`'si güncel gruptan farklıysa 409 `E2EE_EPOCH_CONFLICT`, mesaj ve düzenlemede 409 `E2EE_GROUP_STALE`. İstemci alanı gerekmez, eski sürüm de korunur. `generation = 1` iken davranış bugünkü gibidir.
- `postCommit` koşullu UPDATE'i `groupId` ile de sınırlanır (okuma ile yazma arasındaki yeniden kurmaya karşı).
- **Bayrak kanala bağlıdır:** liste doluysa kanalın TÜM üyeleri listede olmalı (E8 arama listesiyle aynı kural). Kanal durumu `generation` ve `rebuild` (bu kanalda izinli mi) döner. Kapalıyken iki yeni uç 409 `E2EE_REBUILD_NOT_ALLOWED`.
- **Katılma isteği:** cevap `{ generation, waitMs }` (süreyi sunucu sayar, cihaz saati karışmaz). 10 dk'dan genç istek tekrarlanınca süre baştan başlamaz ve yeniden yayın yapılmaz. Yeniden kurma epoch çakışmasıyla reddedilirse istek silinir, 20 sn baştan sayılır. Cihaza Welcome yazılınca ve üye ayrılınca istek silinir.
- **`E2eeGroup.createdAt` değişmez** (sohbetteki şifreleme ayracının zamanı), `createdById` yeni kuran olur.
- **Nesle göre süzülenler:** `needs-sync`, `commits` (varsayılan güncel), push'a eklenen commit'ler (C66). Arama token cevabına `e2eeGeneration` eklenir.
- Sınırlar denetim kaydından sayılır, yalnız başarılı kurulum sayılır; kanal sınırı grup satırı kilitliyken denetlenir.
- **Bilinen sınır:** eski grubun Welcome'ını hiç almamış cihaz, yeniden kurmadan önce ona gönderilen mesajları açamaz (bekleyen Welcome silinir).
- **Kurucu cihaz üyelik dönemine bağlıdır:** gruptan çıkarılıp geri eklenen kurucu, kuruluş commit'i şimdiki üyeliğinden eskiyse grupta sayılmaz (`needs-sync` ve yeniden kurma kapısı). Aksi halde ne eklenebilir ne yeniden kurabilirdi.
- **İstemci adımına not:** epoch çakışmasında `currentEpoch` gönderilenle aynı olabilir (nesil değişmiştir); istemci durumu, `groupId` dahil, baştan okur. Welcome'a katılırken cihaz kaydından sonra, grup kaydından önce kapanma da bu adımda ele alınır: sunucu Welcome'ı teslim sayarsa cihaz yeniden kuramaz.

## §12 Rev.3 (2027-01-01, Adım 2 istemci kararları)
- **Açılış yalnız dürter, gönderim kurar.** Sohbet açılınca grupta olmayan cihaz katılma isteği yollar; yeniden kurma yalnız mesaj gönderilirken yapılır. Bekleme süresi açılışta başladığı için gönderimde çoğunlukla kısalır.
- 🔴 **Bekleme kilit DIŞINDA.** 20 sn boyunca motor kilidi tutulmaz (Welcome ancak öyle işlenir). Welcome ya da `devices-changed` bekleyeni erken uyandırır. Hazırlık en çok 90 sn sürer, sonra mesaj "Tekrar dene" ile kalır.
- 🔴 **Kurulan grup, sunucuya gitmeden önce yerelde "bekleyen" olarak saklanır** (ilk kurulum ve yeniden kurma). Sunucu kabul edip cevap kaybolursa ya da uygulama o an kapanırsa cihaz üye sayılır ama grubu olmazdı: kalıcı kilit. Sonraki okumada sunucunun `groupId`'si bekleyenle aynıysa grup oradan alınır. Kesin ret (HTTP cevabı olan 4xx) bekleyeni siler, belirsiz hata silmez.
- 🔴 **Welcome'da önce grup, sonra cihaz yazılır** (eski sıranın tersi). Arada kapanırsa anahtar hâlâ durur, Welcome yeniden işlenir ve kayıp olmaz.
- Bekleyen grup birden çok olabilir (yolda kalan istek sonraki denemeden sonra da ulaşabilir); hepsi ancak cihaz güncel grupta ETKİN olunca silinir.
- **Arşivde tanınmayan cihazın commit'i** uygulanmaz, arkasındaki eski mesajlar geçici olarak "çözülemedi" kalır; güncel sohbet okunmaya devam eder ve uyarı bandı çıkmaz. Güncel grupta kural aynen sürer (uyarı + durma).
- **Arşiv:** yalnız nesil değişiminde ve grup etkinse. Arşiv mesajın epoch'una TAM o kadar ilerletilir (sonrasına değil), yalnız geçmiş okunurken; canlı tek mesaj arşivi ilerletmez. Çıkarılmış (pasif) eski grup arşivlenmez.
- **Çözmede grup seçimi:** başlıktaki `groupId` sunucunun güncel grubuysa ve yerelde yoksa sonuç geçicidir, kalıcı "çözülemedi" yazılmaz. Bilinmeyen eski grup ise cihaz öncesi sayılır.
- **Cihaz satırı:** önceki grubun bilinen yaprakları nesil değişiminde saklanır, yeni grup bununla karşılaştırılır; sabitlenmiş kimlikler ve görülen üyeler nesil değişiminde silinmez. Önceki grubu hiç görmemiş yeni cihaz karşılaştıramaz, orada ilk görüş kuralı geçerlidir.
- `commits` isteği yerel grubun neslini açıkça söyler (durum okuma ile commit okuma arasında yeniden kurulursa yabancı commit işlenmesin). Sunucu nesil bildirmiyorsa alan gönderilmez.
- **Karşı tarafın cihazı yoksa** mesaj ekranda bekler (süre sınırı yok, silinebilir), cihaz gelince kendiliğinden gider. Bekleyen mesaj bugünkü gibi yalnız bellektedir: uygulama kapanırsa gider. Bekleme göstergesi olmayan yollarda (ekli gönderim, paylaşım, düzenleme) bu durum hemen hata metni olur, içerik kutuda kalır.
- **Hızlı cevap** bayat grupla reddedilirse bildirimde bugünkü "Gönderilemedi: {metin}" kalır, kullanıcı uygulamadan gönderir; otomatik yeniden gönderme yok.
- **Kapsam dışı, bilinen:** sıradan üyelik commit'inin cevabı kaybolursa cihaz kendi commit'ini işleyemez (D110 ailesi).
