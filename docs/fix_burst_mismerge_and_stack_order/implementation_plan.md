# 実装計画：同一秒・32KB境界パディング画像の誤統合防止 ＆ 連写スタック・ソート修正・DB修復

## 1. 背景と確定した根本原因
- Sony α（`ILCE-6500` 等）などのJPEGでは、ファイルサイズが **32,768 bytes（32KB）境界へゼロパディング** され、かつ標準EXIF `SubSecTimeOriginal` (`0x9291`) が記録されない。
- 従来の `_compute_content_key()` / `_upsert_single_photo_in_tx()` は `date_taken（秒単位）+ file_size + 露出値` のみで同一画像と判定していたため、同一秒内の連写で同じ32KBバケットに入った別コマ（例: `DSC09635.JPG` と `DSC09636.JPG`）が 1つの `photo_id` に誤統合・吸収されていた。
- また、連写スタック（`burst`）・重複サムネイル流用・重複メタデータ継承・重複スタック（`duplicate`）・一覧ソート順（`date_taken DESC`）にも同一秒・同一サイズ前提の連鎖的な不具合が存在していた。

## 2. 設計方針と連鎖バグ対策
1. **専用カラム `burst_seq INTEGER` の新設**
   - MakerNote由来の連写シーケンス番号は `subsec_time` に混入させず（小数秒計算・EXIF書出し・辞書順比較の破壊防止）、`photos.burst_seq`（`NULL`: 未調査、`0`: 調査済み非連写、`>= 1`: 連写番号）として独立管理する。
2. **平文MakerNote連写番号の抽出（`server/makernote_seq.py`）**
   - Sony (`0xB04A`), Fujifilm (`0x1101`), Panasonic (`0x002B`) の連写シーケンス番号を高速かつ安全に抽出する。Exifなし・MakerNoteなしの通常画像ではファイル再openゼロで `0` を返す。
3. **オンデマンドバイナリ照合による誤統合の完全防止**
   - `_upsert_single_photo_in_tx` において `content_key` / `date_taken + file_size` の既存候補と衝突した場合、オンライン実ファイル同士なら `compute_file_sample_hash()` を照合する。ハッシュが異なる場合は双方に `|h:<hash>` を確定付与して別 `photo_id` として登録し、同一バイナリの場合のみリンク統合する。
   - `find_existing_thumbnail_for_duplicate`, `find_duplicate_photo_match`, `recalculate_duplicate_stacks` も厳格にハッシュ一致または `subsec_time` 一致に限定し、別コマへのサムネイル・評価・タグの誤コピーを遮断する。
4. **連写スタック 3段階優先順位 ＆ ソート順修正**
   - 第1優先: 標準EXIF `subsec_time`
   - 第2優先: MakerNote `burst_seq > 0`（`curr_seq > prev_seq` で単調増加時のみ連結し、次連写開始で分割）
   - 第3優先（両方なし）: `burst` スタック化しない（露出差による `bracket`、`thmod_` 派生、`subsec_time` 付きレタッチ派生は維持）
   - `date_taken DESC` / `date_taken ASC` / スタックメンバー順を `date_taken`, `subsec_time`, `burst_seq`, `file_name` で統一する。
5. **既存DB修復モジュール（`server/database/burst_repair.py`）**
   - 既に1つの `photo_id` へ誤統合された複数コマ（複数ドライブ横断ケースやオフラインリンク混在を含む）をバイナリサンプリングハッシュでバケット分離・復元し、`burst_seq` 補完・汚染サムネイル浄化・スタック再構築を行う。
   - フォルダスキャン時・起動後バックグラウンド移行・設定モーダル（`POST /api/database/repair-bursts`）の3導線へ配線する。

## 3. 検証計画
- `tests/test_burst_mismerge_and_stack.py` を新設し、32KB境界ゼロパディング連写、MakerNote抽出（Sony/Fujifilm/Panasonic）、第3優先非スタック化、ソート順、単一/複数ドライブ誤統合の修復とべき等性、未変更フォルダ再スキャン自動修復、およびバックグラウンド修復時事前バックアップ（`library_pre_burst_repair_*` 分離・接続非破壊）を検証する。
- `tests/test_backup_and_updater.py` に稼働中接続共存・WAL解除 (`journal_mode=delete`)・プレフィックス分離・`_1` 連番日時解析・`/api/database/backup` 互換テストを追加する。
- `.\python\python.exe -X utf8 -m unittest discover -s tests -p "test_*.py"` で全テスト合格を確認する。
