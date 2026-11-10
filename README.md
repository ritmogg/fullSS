# FullSS – Tam Sayfa Ekran Görüntüsü (Chrome eklentisi)

FireShot benzeri, Manifest V3 Chrome eklentisi. Derleme adımı ve bağımlılık yok.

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

## Yapı
- `src/background/service-worker.js` – yakalama orkestrasyonu (kaydır → captureVisibleTab → IndexedDB)
- `src/content/capture-agent.js` – sayfa ölçümü, kaydırma, fixed/sticky gizleme, geri yükleme
- `src/content/selection-overlay.js` – bölge seçim katmanı
- `src/shared/` – sabitler, IndexedDB, birleştirme (stitch), PDF yazıcı, dosya adı
- `src/editor/` – editör; `src/popup/`, `src/options/` – arayüz
- Bileşen sözleşmesi: `CONTRACT.md`
