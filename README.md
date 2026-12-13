# Qo'qonim — Qo'qon GAI xaritasi

Qo'qonda GAI postlari, patrullar, radarlar va tekshiruv joylarini **bepul xaritada** (OpenStreetMap) ko'rish va xabar berish ilovasi.

## Imkoniyatlar

- 🗺️ **Bepul xarita** — 4 qatlam: Yorug' (Wikimedia/OSM), Ko'cha (OSM), Sun'iy yo'ldosh (Esri + yozuvlar), Topografik (OpenTopoMap). Barchasi API kalitsiz tekshirilgan (CARTO kalit so'ragani uchun ishlatilmaydi — "API KEY REQUIRED" yozuvi aynan undan edi). Yaqin GAI belgilari klasterga yig'iladi, "hozir faol" belgilar pulsatsiyalanadi
- 📍 Qo'qon shahri atrofidagi GAI postlar, patrullar, radarlar, tekshiruv nuqtalari belgilar bilan
- 🔎 Ko'cha qidiruvi (ro'yxat bo'yicha + OpenStreetMap Nominatim qidiruvi)
- ➕ **"GAI xabar berish"** — xaritani bosib, yangi joy qo'shish
- ✅ **"Hozir ham shu yerda"** — boshqa foydalanuvchilar xabarni tasdiqlashi (vaqt yangilanadi)
- 📡 **Jonli kuzatuv** — o'z joylashuv jonli ko'rsatiladi (harakat yo'nalishi strelkasi, tezlik, aniqlik), xarita siz bilan siljiydi
- 🚨 **Yaqinlik ogohlantirishi** — GAIga 1000 m qolganda banner, 500 m da tebranish va ogohlantirish
- 🔄 **Aylanib o'tish yo'li** — GAIga yaqinlashganda (yoki marker tugmasi bilan) OSRM orqali GAI ni ~180 m chetlab o'tadigan yashil marshrut chiziladi, masofa/vaqt ko'rsatiladi
- 🚔 **Antiradar rejimi** — katta tezlik HUD (limit belgisi bilan, oshirilsa qizil), eng yaqin radar/kameraga masofa paneli, 1000/500/200 m da ovozli signal, radar oldinda + tezlik oshsa "Tezlikni kamaytiring!" signali
- 🛣️ **Avtomatik tezlik limiti** — Qo‘qondan 50 km radiusdagi 31 194 yo‘l uchastkasi va 715 aholi punkti bazasi (`speed_limits.json`, OSM/Geofabrik O‘zbekiston ekstraktidan). Joriy ko‘cha nomi va limiti avtomatik aniqlanadi: belgili joylarda OSM `maxspeed`, qolganida O‘zbekiston standartlari (shahar 60 / aholi punkti 70 / shahardan tashqari 100 / hovli 20). Bazani yangilash: `tools/build_speed_db.py`. Qo‘lda limit tanlash ham qolgan (40–90)
- 🧭 **A→B marshrut** — manzillar bo‘yicha OSRM marshruti, qadam-baqadam ko‘rsatmalar, yo‘lda GAI bo‘lsa ogohlantirish va uni chetlab o‘tadigan alternativ marshrut tugmasi
- 🗣️ **Ovozli xabar** — antiradar/GAI ogohlantirishlarini gapirib beradi (ixtiyoriy)
- 💾 **Sozlamalar saqlanadi** — qatlam, filtr, antiradar, ovoz, limit rejimi, 3D holati qayta ochilganda tiklanadi; to‘liq ekran va joylashuv havolasi (share) tugmalari ham bor
- 🌙 **Tungi rejim** — yuqori paneldagi oy/quyosh tugmasi: butun interfeys qorong‘i rangda, 2D xarita invert-filter bilan tungi (sun’iy yo‘ldosh xiralashadi), 3D xarita Fiord tungi uslubiga o‘tadi. Holat saqlanadi, sahifa tungi rangda ochiladi (FOUC yo‘q)
- 🧊 **3D xarita** — xaritadagi kubik tugma: MapLibre GL + OpenFreeMap (kalitsiz) bilan binolar 3D ko‘tariladi, pitch/burchakni aylantirish mumkin. GAI markerlar, jonli joylashuv va aylanib o‘tish marshruti 3Dda ham sinxron ishlaydi. To‘g‘ridan-to‘g‘ri: `?3d=1&z=17`
- 🧭 "Mening joylashuvim" tugmasi, Qo'qon markaziga qaytish
- 📱 Mobil qurilmalarga mos (pastki panel ro'yxat)

- 📡 **Realtime (Rust backend)** — barcha qurilmalar bitta jonli xaritada: xabar yaratish/tasdiqlash/o'chirish WS orqali darhol hammaga tarqaladi, onlayn foydalanuvchilar soni ko'rinadi. Aloqa uzilsa avtomatik qayta ulanadi (eksponensial backoff + heartbeat), offline yaratilgan xabarlar navbatda saqlanib, aloqa qaytgach yuboriladi
- 📲 **Native ilova** — Capacitor bilan Android APK (`Qo‘qonim-debug.apk`, qurilgan) va iOS loyiha (`ios/`) tayyor; PWA sifatida ham o‘rnatiladi (service worker keshi)

Ma'lumotlar serverda (Rust) saqlanadi; brauzerdagi `localStorage` offline zaxira/navbat uchun ishlatiladi.

## Ishga tushirish (Rust backend — tavsiya etiladi)

```bash
cd backend
cargo build --release          # bir marta
PORT=8000 ./target/release/qoqonim-backend
# Brauzerda: http://localhost:8000   (API: /api/reports, WS: /ws, health: /api/health)
```

Backend frontendni ham beradi (statik fayllar loyihaning o'zida). Ma'lumotlar `backend/data/reports.json` ga yoziladi (atomik).

Testlar: `cd backend && cargo test` (REST + WebSocket broadcast + idempotentlik).

Statik server bilan ham ochish mumkin (realtime ishlamaydi, faqat ko'rish):
`python3 -m http.server 8000` — ilova buni sezib, lokal rejimda ishlaydi.

## Native ilova (Android / iOS)

```bash
./scripts/prepare-www.sh       # www/ ga web fayllar + backend manzili (QOQONIM_API_BASE)
npx cap sync android

# Android APK (JDK 21 kerak):
cd android && JAVA_HOME=/path/to/jdk-21 ./gradlew assembleDebug
# Natija: android/app/build/outputs/apk/debug/app-debug.apk  (yoki ildizdagi Qo‘qonim-debug.apk)

# iOS (macOS + Xcode kerak):
npx cap sync ios && npx cap open ios   # Xcode'da Archive/signing
```

Izoh: `@capacitor/geolocation` pluginining JS qismi ishlatilmaydi — WebView `navigator.geolocation` Android/iOS da ishlaydi (ruxsatlar manifesda/plistda belgilangan, emulatorda tekshirilgan). Backend manzili native ilovada `www/config.js` dagi `QOQONIM_API_BASE` orqali beriladi.

## Fayllar

| Fayl | Vazifa |
|------|--------|
| `index.html` | Sahifa, qidiruv, tugmalar, qo'shish oynasi |
| `styles.css` | Dizayn |
| `app.js` | Xarita, markerlar, filtrlar, xabar qo'shish/tasdiqlash, geolokatsiya |
| `data.js` | Boshlang'ich joylar (seed, backend bo'lmaganda) |
| `config.js` | Backend manzili (native buildda `www/config.js` ga yoziladi) |
| `speed_limits.json` | 50 km tezlik limiti bazasi (`tools/build_speed_db.py` yaratadi) |
| `manifest.webmanifest` + `service-worker.js` + `icons/` | PWA (o'rnatiladigan ilova, offline qobiq) |
| `backend/` | Rust backend (axum + tokio): REST + WebSocket realtime + statik hosting |
| `android/` · `ios/` | Capacitor native loyihalar |
| `www/` | `scripts/prepare-www.sh` yig'adigan native web-content |
| `capacitor.config.json`, `package.json` | Capacitor sozlamalari |

## Eslatma

Bu xarita foydalanuvchilar xabari asosida yangilanadi, rasmiy manba emas; yo'l belgilari har doim ustun. Test xabarlari (`RT TEST`, `OFFLINE TEST`) backend ma'lumotlaridan tozalangan bo'lishi mumkin — `backend/data/reports.json` ni o'chirib qayta ishga tushirsangiz, seedlar yana yaratiladi.

Xarita ma'lumotlari: © OpenStreetMap contributors (ODbL).
