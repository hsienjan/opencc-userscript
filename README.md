# OpenCC Userscript v0.2

這是一個不依賴瀏覽器 extension manifest 的 userscript，目標是把 `opencc-extension` 的核心能力搬到 Safari、Chrome、Firefox 可用的 userscript 環境，並補上自訂詞組、不轉換規則與站點設定。

## Repo 簡介

- 名稱建議：`opencc-userscript`
- 一句介紹：以 OpenCC 為基礎的瀏覽器 userscript，支援繁簡轉換、自訂詞組、不轉換規則與站點設定。

## 目前功能

- 整頁中文簡繁轉換
- 自動模式
- 自訂詞組規則
- 不轉換規則
- 後置修正規則
- 網站模式：標準 / 混合 / 手動
- 懸浮 launcher 與可收合主面板
- 面板內規則管理 UI
- 網站白名單 / 黑名單 / 排除選擇器
- 新規則預設範圍：主機 / 來源 / 全域
- 規則匯出 / 匯入
- 規則搜尋與篩選
- 用選取文字快速建立規則
- SPA / 局部換頁復原
- `open` shadow DOM 掃描與增量觀察
- X.com / Twitter / YouTube / Reddit 預設保守模式與額外排除 selector

## 安裝

1. 安裝 Tampermonkey、Userscripts 或 Violentmonkey。
2. 新增 script。
3. 將 [opencc-userscript.user.js](./opencc-userscript.user.js) 的內容貼入。
4. 儲存後重新整理頁面。

## 專案結構

- [opencc-userscript.user.js](./opencc-userscript.user.js)：userscript 主檔
- [README.md](./README.md)：使用說明
- [CHANGELOG.md](./CHANGELOG.md)：版本變更紀錄
- [LICENSE](./LICENSE)：授權條款
- [RELEASE_NOTES_v0.2.0.md](./RELEASE_NOTES_v0.2.0.md)：首版 release note
- [examples/default-rules.tw.json](./examples/default-rules.tw.json)：可匯入的範例規則

## 使用方式

- 右下角會常駐懸浮 launcher，點擊後展開主面板。
- 點擊面板外部或按 `Esc` 可收起主面板。
- `轉換頁面`：手動轉換整頁。
- `啟用`：整體開關。
- `自動`：啟用動態增量轉換。
- `網站設定`：編輯白名單、黑名單、排除選擇器與新規則預設範圍。
- `規則`：新增、編輯、停用、刪除規則。
- `使用選取文字` / `選取設為不轉換` / `選取設為自訂詞組`：用目前選取文字快速建規則。
- `設為全域` / `使用目前主機` / `使用目前來源`：快速設定規則套用範圍。
- `匯出` / `匯入`：用 JSON 備份或還原規則。

## 規則範本

- 可直接匯入 [examples/default-rules.tw.json](./examples/default-rules.tw.json) 作為起始規則。
- 建議先依自己的常用網站與術語調整，再逐步擴充。

## 測試建議

- 一般中文文章站：確認首次轉換速度與自動模式表現。
- X.com 這類混合語言網站：確認閱讀內容會轉，輸入區不會被誤改。
- 含 `code` / `pre` 的引用或可複製文字區塊：確認會正常轉換。
- 站內不整頁重載的網站：確認換頁後 launcher、面板與自動轉換仍正常。
- 有自訂詞組或不轉換規則的網站：確認規則會立即生效且不會重覆擴寫。

## 已知限制

- 變更方向後不保證能無損還原原始頁面，必要時請重新整理。
- 目前只支援 `open` shadow DOM，不支援 `closed` shadow DOM。
- 匯出 / 匯入仍使用 prompt 視窗。
- 尚未加入真正的選取文字局部轉換。
