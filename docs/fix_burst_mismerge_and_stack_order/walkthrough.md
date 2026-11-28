# 修正内容の確認 (Walkthrough)：同一秒・32KB境界パディング誤統合防止 ＆ 連写スタック/ソート修正 ＆ DB修復実装

## 1. 実装サマリー
1. **DBスキーマ拡張 (`server/database/schema.py`)**
   - `photos` テーブルに連写シーケンス番号専用カラム **`burst_seq INTEGER`**（`NULL`: 未調査、`0`: 調査済み非連写、`>= 1`: 連写番号）を追加し、`fast_boot=True` 起動パス・通常初期化・旧スキーマ再構築の全経路を同期。
2. **平文MakerNote連写シーケンス抽出 (`server/makernote_seq.py`・`scanner.py`・`raw_loader.py`)**
   - Sony (`0xB04A`)、Fujifilm (`0x1101`)、Panasonic (`0x002B`) の平文MakerNoteから連写番号を抽出し、`burst_seq` に格納（`subsec_time` とは完全分離し小数秒計算やEXIF書き出しへの干渉を防止）。
   - ExifありかつMakerNoteなし、およびExifなしの通常画像ではファイル再 `open()` ゼロで `0` を返却。
3. **同一秒・同一32KBサイズ衝突の完全分離 (`photos.py`・`thumbnails.py`・`duplicates.py`・`preload_thumbnails.py`)**
   - `_compute_content_key()` に `burst_seq > 0`（`|seq:<n>`）および既確定 `|h:<hash>` 維持を追加。
   - `_upsert_single_photo_in_tx()` および `find_duplicate_photo_match()` で既存候補と一致した際、オンライン実ファイル同士なら `compute_file_sample_hash()` をオンデマンド照合し、バイナリ不一致時は既存側・新規側双方に `|h:<hash>` を確定付与して別 `photo_id` として分離登録。
   - `find_existing_thumbnail_for_duplicate()` をバイナリハッシュまたは `subsec_time` 付き一致のみに厳格化し、別コマへのサムネイルBLOB誤流用を遮断。
4. **連写スタック 3段階優先ルール ＆ ソート順統一 (`stacks.py`・`photos.py`・`frontend/js/mobile.js`)**
   - **第1優先**: `subsec_time`（標準EXIF）による連写スタック化。
   - **第2優先**: `burst_seq > 0` が単調増加（`curr_seq > prev_seq`）する場合のみ連写スタック化（カウンタ一周 `DSC09999 -> DSC00001` でも連写順に整列し、次連写 `seq=1` 開始位置で分割）。
   - **第3優先**: 両方欠落時は **`burst` スタック化しない**（露出差 `bracket` および `thmod_` 派生・`subsec_time` 付きレタッチ派生は維持）。
   - 安全弁3を「`file_size` 一致」から「`content_key` 一致」へ変更し、`recalculate_duplicate_stacks()` も `content_key` 単位の厳格グループ化へ変更。
   - `date_taken DESC` / `date_taken ASC` / スタックメンバー順を `date_taken`, `subsec_time`, `burst_seq`, `file_name` で統一し、秒単位の並び逆転を解消。
5. **既存DB誤統合修復モジュール ＆ 3導線配線 (`server/database/burst_repair.py`・`scanner.py`・`folder_diff.py`・`app.py`・`frontend/`)**
   - `repair_mismerged_burst_links()`: 複数の別コマが1つの `photo_id` に誤統合されたレコード（単一フォルダおよび複数ドライブ横断の4リンク・オフライン混在含む）をバイナリサンプルハッシュでバケット分離・復元し、手動タグ保持・新規コマ評価 `0` 初期化・汚染サムネイル削除・メタデータ再取得を実施（べき等）。
   - `backfill_missing_burst_seq()`: 同一フォルダ内の近接時刻（±2秒）候補について未取得の `burst_seq` を補完。
   - **3導線**: ①フォルダスキャン / 差分リフレッシュ（未変更フォルダの再スキャンでも自動修復・スタック再構築）②起動後バックグラウンド移行 (`repair_burst_mismerge_v1`) ③設定モーダル「連写・同一サイズ写真の誤統合修復 ＆ スタック再計算」ボタン (`POST /api/database/repair-bursts`)。

6. **DBバックアップ不具合の一括修正 (`stats.py`・`burst_repair.py`・`app.py`・`folder_tree.js`・`maintenance_reminders.js`)**
   - **接続破壊の根絶**: `backup_database()` から `close_all_connections()` / `close_thread_connection()` を撤廃し、稼働中接続がある場合は SQLite Online Backup API (`conn.backup(..., pages=4000, sleep=0.002)`) で無停止コピーを実施。コピー後は `PRAGMA journal_mode = DELETE` へ切り替えて単体完結化＋整合性オープン検証を行い、`_1` 付き同秒バックアップ名も日時解析できるよう修正。
   - **修復時事前バックアップの3フェーズ分離**: `repair_mismerged_burst_links()` を「①読み取り＋ロック外ハッシュ分類 → ②トランザクション外での事前バックアップ → ③書き込みトランザクション」へ分離し、`Cannot operate on a closed database` を解消。バックグラウンド移行時は専用プレフィックス `library_pre_burst_repair` を使い、手動バックアップ5世代枠を圧迫しないよう分離。
   - **API / UI 完了表示・退避案内モーダルの修正**: `POST /api/database/backup` のレスポンスでトップレベル `filename` と `result.filename` の双方を返し、`folder_tree.js` / `maintenance_reminders.js` も `data.result || data` を安全に読むよう修正（空ファイル名トーストと完了後案内モーダル不発を解消）。
   - **定期バックアップ確認モーダルの堅牢化 (`maintenance_reminders.js`)**: 他モーダル待機対象を `.modal-backdrop, .modal-overlay` に統一、バックアップ開始トースト表示・失敗時の `showToast(..., 'error')` 可視化・非JSONエラー応答安全化、および `pm_backup_reminder_dismissed_date` を「あとで」選択時またはバックアップ成功後にのみ保存するよう変更。

## 2. 検証結果
- 新規・強化テスト [`tests/test_burst_mismerge_and_stack.py`](file:///c:/Users/zony0/Documents/photo-manager/tests/test_burst_mismerge_and_stack.py)（5テストケース）および [`tests/test_backup_and_updater.py`](file:///c:/Users/zony0/Documents/photo-manager/tests/test_backup_and_updater.py)（6テストケース）: 全件合格。
- 全テストスイート一括実行（`.\python\python.exe -X utf8 -m unittest discover -s tests -p "test_*.py"`）: **`Ran 132 tests in 24.419s` — `OK`（全132件合格）**。
