# Release Notes - v2.6.3

- **Tag**: `v2.6.3`
- **Title**: `TETHERACT pm v2.6.3 - 重複写真の個別フォルダ展開・フィルタ連動リネーム修正`
- **Release Date**: `2026-11-30`

---

## 日本語 (Japanese)

### 主な変更点
- **重複「保存パス」の個別フォルダ展開**: インスペクタで重複写真の保存先リンクをクリックした際、常に先頭フォルダではなくクリックした行（`link_id`）のフォルダをエクスプローラーで開くようにしました。
- **フォルダフィルタ連動の優先表示とリネーム対象統一**: フォルダ絞り込み中は該当フォルダ側のリンクを一覧先頭・強調表示とし、単一／一括リネームおよびクイック「フォルダを開く」の対象もそのフォルダへ揃えました（副リンクのリネーム時は代表パスを上書きしません）。
- **外部フォルダ絞り込み時の誤リネーム防止**: `Loome` 外のフォルダで絞り込み中は、`Loome` 側に重複コピーがあってもリネーム対象外とするよう保護しました。

### 導入・更新手順
- **新規導入 (`Tetheract_v2.6.3.zip`)**: 解凍して `Tetheract.exe` を起動してください。
- **PC版更新 (`Tetheract_v2.6.3diff.zip`)**: 設定の「GitHubで更新を確認」から適用するか、`diff.zip` を解凍せず `Tetheract.exe` と同じフォルダへ置いて起動してください（`cache/`・`Loome/` は保持）。
- **Android版更新**: 同梱の `android/Tetheract_Android.apk` (`v2.6.3`) を上書きインストールしてください。

---

## English

### What's New
- **Per-Link Folder Open**: Clicking any duplicate path link in the Inspector now opens that specific link's folder (`link_id`) in Explorer instead of always opening the primary copy.
- **Folder-Filter-Aware Context & Rename**: While filtering by a folder, matching links are prioritized and highlighted first, and both single/batch rename and quick "Open Folder" target the filtered folder's link while keeping the primary `photos` record intact when renaming a secondary link.
- **Guard for External Folder Filters**: When filtering by an external (non-`Loome`) folder, duplicate copies inside `Loome` are excluded from renaming to avoid unintended changes.

### Setup & Update
- **Fresh Install (`Tetheract_v2.6.3.zip`)**: Extract and run `Tetheract.exe`.
- **PC Update (`Tetheract_v2.6.3diff.zip`)**: Apply via Settings -> "Check GitHub Updates", or place the unextracted `diff.zip` next to `Tetheract.exe` and launch (`cache/` and `Loome/` are preserved).
- **Android App**: Install `android/Tetheract_Android.apk` (`v2.6.3`) over the existing app.
