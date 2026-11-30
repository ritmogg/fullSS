# FullSS – Ekran Görüntüsü ve Video Kaydı (Chrome eklentisi)

FireShot benzeri, Manifest V3 Chrome eklentisi: tam sayfa ekran görüntüsü + işaretleme yaparak video kaydı. Derleme adımı ve bağımlılık yok.

## Kurulum
1. Chrome'da `chrome://extensions` açın, sağ üstten **Geliştirici modu**nu açın.
2. **Paketlenmemiş öğe yükle** → bu klasörü (`fullSS`) seçin.
3. Araç çubuğundaki FullSS ikonunu sabitleyin.

## Kullanım
| İşlem | Kısayol |
|---|---|
| Tüm sayfayı yakala (kaydırarak birleştirir) | Alt+Shift+F |
| Görünen alanı yakala | Alt+Shift+V |
| Seçili alanı yakala (fareyle sürükle, Esc iptal) | Alt+Shift+S |

Sağ tık menüsünden de erişilebilir. Yakalama sonrası editör açılır:
- **Tam sayfayı kaydet** – PNG / JPEG / PDF (sığdır) / PDF (A4), Ctrl+S
- **Kırp** – ayrı mod: tutamaçlarla seç → *Kırpmayı uygula* (Enter), *Seçimi indir*, *İptal* (Esc)
- Çizim: Dikdörtgen, Ok, Kalem, Metin, Vurgula, Bulanıklaştır; renk/kalınlık; Geri al/Yinele (Ctrl+Z / Ctrl+Shift+Z)
- Panoya kopyala, Yazdır, yakınlaştırma (Ctrl+tekerlek, Ctrl+0 sığdır, Ctrl+1 %100)

Ayarlar sayfasında: varsayılan format, JPEG kalitesi, sabit öğeleri/kaydırma çubuklarını gizleme,
kare arası gecikme, dosya adı şablonu, editör yerine doğrudan indirme.

## Video kaydı
Popup'ta **Video kaydı** sekmesi (veya Alt+Shift+R):
- **Sekme** – sekmeyi kaydeder; sayfada çıkan kontrol çubuğuyla kayıt sırasında çizim yapabilirsiniz:
  Kalem, Geçici kalem (2,5 sn'de kaybolur), Ok, Dikdörtgen, Vurgulayıcı, Spot ışığı; tıklama halkaları,
  imleç vurgusu. Kısayollar: Alt+1…7 araçlar, Alt+C temizle, Esc imleç. 3-2-1 geri sayım videoya girmez.
- **Ekran** – küçük bir FullSS penceresi açılır, "Ekranı seç ve kaydı başlat" ile tüm ekran / pencere / sekme seçilir
  (işaretleme yok). Pencereyi kapatmayın, küçültebilirsiniz. macOS'ta Chrome'a *Ekran Kaydı* izni gerekir.
- Mikrofon ve sekme/sistem sesi, kalite (720p/1080p/1440p), kare hızı, MP4 (desteklenmezse WebM).
- Kayıt bitince video sayfası açılır: oynatıcı, baş/son kırpma (küçük resim şeridiyle), MP4/WebM indirme,
  **Kayıtlarım** listesi. Kayıtlar 7 gün sonra otomatik silinir.
- İlk mikrofon kullanımında izin sayfası açılabilir (Ayarlar → "Mikrofon iznini ver").

## Yapı
- `src/background/service-worker.js` – yakalama orkestrasyonu (kaydır → captureVisibleTab → IndexedDB)
- `src/content/capture-agent.js` – sayfa ölçümü, kaydırma, fixed/sticky gizleme, geri yükleme
- `src/content/selection-overlay.js` – bölge seçim katmanı
- `src/shared/` – sabitler, IndexedDB, birleştirme (stitch), PDF yazıcı, dosya adı
- `src/editor/` – editör; `src/popup/`, `src/options/` – arayüz
- `src/background/recorder.js` – video kayıt durum makinesi; `src/offscreen/` – sekme kaydı (offscreen belge) ve ortak kayıt motoru
- `src/recorder/` – ekran kaydı penceresi; `src/content/record-overlay.js` – kayıt sırasında çizim katmanı ve kontrol çubuğu
- `src/video/` – video önizleme, kırpma, dışa aktarma; `src/permissions/` – mikrofon izni sayfası
- Bileşen sözleşmeleri: `CONTRACT.md`, `VIDEO-CONTRACT.md`
