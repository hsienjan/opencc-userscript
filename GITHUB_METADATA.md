# GitHub Metadata

## Repository Name

`opencc-userscript`

## Description

以 OpenCC 為基礎的瀏覽器 userscript，支援繁簡轉換、自訂詞組、不轉換規則與站點設定。

## Suggested Topics

- `userscript`
- `opencc`
- `chinese`
- `traditional-chinese`
- `simplified-chinese`
- `tampermonkey`
- `violenmonkey`
- `safari`
- `firefox`
- `chrome`

## Release Text

### v0.2.0

OpenCC Userscript 的首個可用版本。

重點功能：

- 支援整頁中文變體轉換
- 支援自動模式與動態增量更新
- 支援自訂詞組、不轉換、後置修正規則
- 支援網站白名單、黑名單與排除選擇器
- 支援規則搜尋、篩選、匯出、匯入
- 支援用選取文字快速建立規則
- 支援 SPA / 局部換頁復原
- 支援 `open` shadow DOM
- 提供懸浮 launcher 與可收合主面板
- 介面已改為台灣中文

已知限制：

- 變更方向後不保證能無損還原原始頁面
- `closed` shadow DOM 無法處理
- 匯出 / 匯入仍使用 prompt 視窗
- 尚未支援真正的選取文字局部轉換
