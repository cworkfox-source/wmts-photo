# wmts-photo：正射影像 × 地籍圖套疊

以國土測繪中心 WMTS 正射影像（PHOTO2）為底圖，清晰化後套疊使用者自選的地籍圖 KML／KMZ。
**僅供輔助判讀，不得作為量測、鑑界或權利認定依據。**

## 開啟網站

GitHub Pages 啟用後：<https://cworkfox-source.github.io/wmts-photo/>

啟用步驟（只需一次）：倉庫 Settings → Pages → Source 選「Deploy from a branch」→ 選擇分支與 `/docs` → Save。

Windows 也可下載倉庫後直接點開 `docs/index.html`。

## 使用

1. 按「選擇 KML／KMZ 檔」，可一次選多個檔案。iPhone 請先將檔案存到「檔案」App。
2. 以「原始／清晰化／左右比對」切換影像；左右比對時拖曳中央把手。
3. 點選宗地可看屬性；「標註欄位」可改用其他欄位（如地號）。

地籍圖只在瀏覽器內讀取，不會上傳；頁面的安全政策（CSP）也禁止網頁對外傳送資料。
本倉庫為公開，請勿提交真實地籍資料（`.gitignore` 已排除 KML／KMZ）。

## 檔案支援

- 面、線、點；ExtendedData 與 HTML 表格屬性；UTF-8、UTF-16、Big5。
- 坐標若為未轉換的 TWD97 TM2，會自動判定並轉換（中央經線可選 121°／119°）。TWD67 無法自動辨識，須先轉換。
- 不支援 GroundOverlay（影像圖層）與 NetworkLink（外部連結），遇到時會提示。

## 影像

2026-12-25 實測：PHOTO2 最細為第 20 級（第 21 級回傳空白），伺服器允許跨網域讀取像素。影像上的「NLSC 年份」浮水印為圖磚原有。

## 清晰化

`bilateralFilter(5,20,5)` → Lanczos 放大 2 倍 → LAB 的 L 通道 CLAHE（2.0，8×8）→ L 通道 unsharp（0.8，sigma＝倍率）。
畫面過大時（輸出逾 1,400 萬像素）不放大。以目前畫面為單位計算，移動地圖後明暗可能略變。
若圖磚伺服器不允許跨網域讀取像素（CORS），自動改用較弱的簡易銳化；此時可改用 `tools/enhance.py` 在電腦上處理。

## 測試

```sh
python tests/parity.py                                   # 網頁演算法與 OpenCV 比對
NODE_PATH=$(npm root -g) node tests/e2e.js [截圖資料夾]  # 瀏覽器驗收（需 Playwright）
```

以上測試使用模擬圖磚與虛構 KML。第三方元件：Leaflet 1.9.4（BSD-2-Clause）、fflate 0.8.4（MIT）。
