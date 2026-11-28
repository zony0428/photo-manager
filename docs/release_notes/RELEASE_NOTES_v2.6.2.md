# Release Notes - v2.6.2

- **Tag**: `v2.6.2`
- **Title**: `TETHERACT pm v2.6.2 - 32KB境界パディング連写の誤統合防止・MakerNote連写スタック/修復・完了通知改善 ＆ DBバックアップ信頼性向上`
- **Release Date**: `2026-11-29`

---

### 概要（今回の更新と v2 系列のポイント）
- [v2.6.2 の主な変更点](#1-v262-の主な変更点) — 同一秒・32KB境界パディング連写（Sony α 等）の誤統合防止、MakerNote 連写シーケンス（Sony / Fujifilm / Panasonic）対応、3段階連写スタック＆撮影日時ソート統一、フォルダ再スキャン・差分リフレッシュ時の自動修復＆完了トースト修復件数併記、および DB オンラインバックアップ信頼性・定期リマインダ UI 改善。
- [v2 系列の主な特徴（v1.8 系列からの主な追加点）](#2-v2-系列の主な特徴v18-系列からの主な追加点) — 同梱 Android アプリ、オンデバイス ONNX プライバシー検出対応 Art Framer、Wi-Fi ロッカー双方向同期、USB 直挿し閲覧＆自動差分取込（Read-Only）、GPS フィールドログ補完、2D 仮想グリッド。
- [導入とアップデート手順](#3-導入とアップデート手順) — 初回フル版 ZIP、解凍不要の差分 `diff.zip`、Android アプリの導入・更新方法（`v1.8.x` と DB・`Loome` 完全互換）。

---

## 日本語 (Japanese)

### 1. v2.6.2 の主な変更点
- **フォルダ再スキャン・差分リフレッシュ時の誤統合修復連携 ＆ 完了トーストの修復枚数併記**（`server/folder_diff.py`, `frontend/js/folder_tree.js`）：
  - ファイル追加・サイズ更新がないフォルダ（同一サイズで別コマが誤統合されていたフォルダ）を「フォルダの内容を更新（差分リフレッシュ）」または「再スキャン」した際、裏で分離修復（`burst_repaired`）が実行されても画面右下の完了トーストに `0枚更新` しか出ず、修復件数が分からなかった問題を解消しました。
  - 差分リフレッシュの未変更時早期スキップ経路でも連写誤統合修復・`burst_seq` 補完・スタック再計算が確実に動作するよう統一し、修復が発生した場合は完了トーストへ **`/ ○枚 誤統合修復`**（リフレッシュで修復のみ行われた場合は **`リフレッシュ完了: ○枚の誤統合を分離修復しました`**）を明示表示します。
- **同一秒・32KB境界パディング連写の誤統合防止 ＆ オンデマンドバイナリ分離**（`server/makernote_seq.py`, `server/database/photos.py`, `server/database/duplicates.py`, `server/database/thumbnails.py`, `server/scanner.py`, `server/database/schema.py`）：
  - Sony α などの一部カメラでは JPEG が 32,768 バイト（32KB）単位にパディングされ、標準 EXIF の `SubSecTimeOriginal`（`0x9291`）が記録されないため、同サイズになった同一秒連写の別コマが `_compute_content_key()` で衝突し 1 枚の `photo_id` へ誤統合されるケースがありました。
  - DB スキーマへ専用カラム **`burst_seq INTEGER`** を追加し、Sony（`0xB04A`）・Fujifilm（`0x1101`）・Panasonic（`0x002B`）の平文 MakerNote から連写シーケンス番号を抽出するパーサを実装しました。あわせてスキャン・重複判定時にオンライン実ファイル同士でオンデマンドにバイナリサンプルハッシュ（`compute_file_sample_hash`）を照合し、異なる実体であれば自動的に `|h:<hash>` 識別キーへ分離登録してサムネイル誤流用を防止します。
- **3段階連写スタックルール・撮影日時ソート統一 ＆ 既存 DB 誤統合修復ツール**（`server/database/stacks.py`, `server/database/burst_repair.py`, `server/app.py`, `frontend/js/mobile.js`, `frontend/js/folder_tree.js`）：
  - 連写スタックを「**第1優先**: `subsec_time`（標準 EXIF） → **第2優先**: `burst_seq > 0` の単調増加（次連写 `seq=1` 境界で分割） → **第3優先**: 両方欠落時は誤スタック防止のため連写スタックしない（※露出ブラケットと `thmod_` 派生は維持）」へ整理しました。PC 版およびモバイル版（`mobile.js`）の撮影日時順（昇順/降順）とスタック内コマ順を `date_taken / subsec_time / burst_seq / file_name` で統一し、秒単位の並び逆転を解消しています。
  - 既存ライブラリ向けに 3 フェーズ構造の修復モジュール（`burst_repair.py`）を追加し、設定モーダル「データベース管理」の **「連写・同一サイズ写真の誤統合修復 ＆ スタック再計算」** ボタン（`POST /api/database/repair-bursts`）、起動後バックグラウンド移行（`repair_burst_mismerge_v1`）、およびフォルダ再スキャン・差分リフレッシュでの自動修復に対応しました。
- **データベースオンラインバックアップの信頼性向上 ＆ 定期案内 UI 改善**（`server/database/stats.py`, `server/database/burst_repair.py`, `server/app.py`, `frontend/js/folder_tree.js`, `frontend/js/maintenance_reminders.js`）：
  - `backup_database()` で他スレッドの使用中接続を強制切断していた処理を廃止し、他接続稼働中や 1GB 境界付近では SQLite Online Backup API へ安全に切り替えるよう修正しました。修復時の事前バックアップもトランザクション外へ分離し、`Cannot operate on a closed database.` による中断を解消しています。
  - バックアップ生成後に `PRAGMA journal_mode = DELETE` による単体完結化、整合性オープン検証、副作用ファイル削除を実施し、バックグラウンド修復前の安全バックアップは専用プレフィックス（`library_pre_burst_repair`）へ分離して手動 5 世代枠や週次リマインダ判定へ干渉しないようにしました。
  - 完了ファイル名欠落による退避案内モーダル不発、および起動時定期バックアップ推奨ダイアログでのエラー無言握りつぶし・失敗前非表示記録・モーダル待機セレクタ不一致（`.modal-backdrop` 対応）を修正しました。

### 2. v2 系列の主な特徴（v1.8 系列からの主な追加点）
PC単体安定版の `v1.8.x` 系列に対し、`v2.x` 系列には以下の機能が統合されています（`cache/library.db` と `Loome` は両系列でそのまま引き継げます）。

- 専用Androidアプリ（`Tetheract_Android.apk`）と親指タッチUI：外部ストアやクラウドを介さず同梱APK（またはQRコード）から直接導入でき、中央丸型GPSダイヤル＋ArtFramer下部メニュー、オンデバイス `YuNet` / `LPD-YuNet` ONNXプライバシー検出、拡大時の親指評価ドック、ピンチ列数切替、タッチ2枚比較（Duel）、タブレット3ペイン表示を備えています。
- Wi-Fiロッカー双方向同期・UI自動ホットアップデートと『母艦に収納（PhoneCase）』：自宅Wi-Fiで写真をスマホ内ロッカーへ同期して外出先でオフライン選別し、帰宅後にワンタップで双方向マージ。リンク時のUI自動更新、手許写真の事前選別とカメラアプリ連携のスマートRAW信号同期・`thmod_*` 自動スタックに対応します。
- 外付けUSBドライブのスマホ直挿し閲覧＆自動差分ダウンリンク（100% Read-Only）：`Loome` 入りのUSBメモリやポータブルSSDをAndroid端末へ直挿しし、書き込みゼロのままフル解像度画像・RAWプレビュー（`Lv.1` / `Lv.2` オンメモリ復号）の閲覧と母艦カタログの片方向自動差分取り込みを行えます。
- Context Tether（GPSフィールドログ）：端末GPSだけで日次軌跡を記録し、撮影時刻照合・線形補間でGPS非搭載カメラの写真へ非破壊で撮影地を付与します。
- 2D仮想グリッドと5ドメイン世代キャッシュによる高速化：数万枚規模でも滑らかな60fpsスクロールとミリ秒単位のフィルタ切替を実現しています。

### 3. 導入とアップデート手順
- 初回導入（フル版 `Tetheract_v2.6.2.zip`）：解凍して `Tetheract.exe` を起動してください（インストール不要）。
- PC版の更新（軽量差分版 `Tetheract_v2.6.2diff.zip`）：`v1.8.0` / `v2.0.0` 以降の環境では、設定の「データベース・保守」タブ内「GitHubで更新を確認」から取得して適用するか、ダウンロードした `Tetheract_v2.6.2diff.zip` を解凍せずに `Tetheract.exe` と同じフォルダへ置いて起動してください（`cache/`・`Loome/`・セキュリティ鍵はすべて保持されます）。
- **Android版の更新**：今回バージョン表記を更新し **`android/Tetheract_Android.apk` (`v2.6.2`)** を再ビルドしています。アプリ内「DB/同期」の通知バナーまたは母艦フォルダ内の `android/Tetheract_Android.apk` から上書きインストールしてご利用ください（ロッカー DB・ペアリング鍵・フィールドログはすべて保持されます）。

---

## English

### 1. What's New in v2.6.2
- **Folder Rescan / Diff-Refresh Burst Repair & Toast Reporting** (`server/folder_diff.py`, `frontend/js/folder_tree.js`):
  - Fixed a gap where running Diff Refresh (`refresh_folder_diff`) on an unchanged folder containing mismerged burst links could exit early before running `repair_mismerged_burst_links()`, and where the completion toast showed `0枚更新` without reporting `burst_repaired`.
  - Both normal folder rescans and diff refreshes now consistently run burst integrity repair, `burst_seq` backfill, and stack recalculation, and report repaired frame counts in the completion toast.
- **Prevent Burst Frame Mismerging on 32KB-Padded JPEGs & MakerNote Sequence Support** (`server/makernote_seq.py`, `server/database/photos.py`, `server/database/duplicates.py`, `server/database/thumbnails.py`, `server/scanner.py`, `server/database/schema.py`):
  - Addressed an issue where cameras that pad JPEG files to 32,768-byte (32KB) boundaries without writing standard EXIF `SubSecTimeOriginal` (`0x9291`) — such as Sony Alpha cameras — could collide in `_compute_content_key()` and merge distinct same-second burst shots into a single `photo_id`.
  - Added a dedicated `burst_seq INTEGER` column and plaintext MakerNote burst-sequence extraction for Sony (`0xB04A`), Fujifilm (`0x1101`), and Panasonic (`0x002B`), plus on-demand `compute_file_sample_hash()` verification to split mismatched binary frames into distinct `|h:<hash>` entries and prevent cross-frame thumbnail reuse.
- **3-Tier Burst Stacking, Unified Sort Order & Existing Library Repair Tool** (`server/database/stacks.py`, `server/database/burst_repair.py`, `server/app.py`, `frontend/js/mobile.js`, `frontend/js/folder_tree.js`):
  - Enforced a 3-tier burst stacking rule (Tier 1: `subsec_time`, Tier 2: monotonically increasing `burst_seq > 0`, Tier 3: do not burst-stack when both are absent, while preserving exposure brackets and `thmod_` edits) and unified `date_taken` / stack-member ordering across desktop and mobile (`date_taken, subsec_time, burst_seq, file_name`).
  - Added an idempotent 3-phase repair routine (`burst_repair.py`) wired into folder rescans, diff refreshes, startup background migration (`repair_burst_mismerge_v1`), and a manual **"Repair Mismerged Bursts & Recalculate Stacks"** button under Settings -> Database Management (`POST /api/database/repair-bursts`).
- **Database Online Backup Reliability & Reminder Modal Fixes** (`server/database/stats.py`, `server/database/burst_repair.py`, `server/app.py`, `frontend/js/folder_tree.js`, `frontend/js/maintenance_reminders.js`):
  - Removed forced connection closing inside `backup_database()`, switching safely to SQLite Online Backup API when peer connections are open or near the 1GB locking boundary, finalizing each backup in `DELETE` journal mode with integrity verification, isolating pre-repair safety backups under the `library_pre_burst_repair` prefix, and fixing `Cannot operate on a closed database.` failures during repair pre-backups.
  - Fixed the API response/UI mismatch that suppressed the post-backup evacuation prompt, and hardened the weekly backup reminder modal (`checkWeeklyBackupReminderOnStartup`) to wait on `.modal-backdrop`, surface errors via toast notifications, and persist the daily dismissal flag only after cancellation or backup success.

### 2. Highlights of the v2 Series (Compared to v1.8 Standalone)
- Bundled Android App (`Tetheract_Android.apk`) & Touch UI: Direct local installation with the center GPS dial, 5-step Art Framer with on-device `YuNet` / `LPD-YuNet` ONNX detection, fullscreen culling dock, pinch column zoom, Touch 2-Up Duel, and 3-pane tablet layout.
- Wi-Fi Locker Sync, Auto UI Hot-Updates & `PhoneCase`: One-tap bidirectional Wi-Fi merge, live LAN streaming, automatic UI bundle hot-updates, and role-aware `Uplink` with smart RAW signal matching.
- 100% Read-Only USB Drive Viewing & Auto Downlink on Android: Zero-write browsing of full-res photos and RAW previews with in-memory `Lv.1` / `Lv.2` decryption and automatic one-way catalog downlink from mother-ship USB drives.
- Context Tether (GPS FieldLog): Offline GPS tracking with timestamp interpolation, clock-drift offset, batch undo, and `.gpx` import/export.
- 2D Virtual Grid & 5-Domain Cache: Smooth 60fps browsing and instant filtering across tens of thousands of photos.

### 3. Setup & Update Guide
- First-Time Setup (`Tetheract_v2.6.2.zip`): Extract the ZIP and run `Tetheract.exe`.
- PC Clean Update (`Tetheract_v2.6.2diff.zip`): Use Settings -> Database & Maintenance -> "Check GitHub Updates", or place `Tetheract_v2.6.2diff.zip` (unextracted) into your app folder and launch `Tetheract.exe` (`cache/`, `Loome/`, and security keys are preserved).
- Android App (`android/Tetheract_Android.apk`): Install the bundled `v2.6.2` APK from the PC "Mobile Sync" page or `android/` folder to keep your Android app in sync (existing locker DB, pairing keys, and FieldLogs are preserved).
