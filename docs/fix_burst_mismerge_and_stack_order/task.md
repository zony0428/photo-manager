# 同一秒・32KB境界パディング画像の誤統合防止 ＆ 連写スタック・ソート修正・DB修復 タスクリスト

## タスク一覧
- [x] ブランチ（`v2`）および影響範囲・連鎖バグの調査完了
- [x] ドキュメント（`task.md`, `implementation_plan.md`）の作成
- [x] DBスキーマ拡張（`server/database/schema.py` へ `burst_seq INTEGER` 追加）
- [x] 平文MakerNote連写シーケンス抽出モジュール（`server/makernote_seq.py`）の新設
- [x] スキャナ・RAWローダ連携（`server/scanner.py`, `server/raw_loader.py`）
- [x] 誤統合防止・ソート順・スタック計算修正（`photos.py`, `thumbnails.py`, `duplicates.py`, `preload_thumbnails.py`, `stacks.py`, `frontend/js/mobile.js`）
- [x] 既存DB誤統合修復 ＆ `burst_seq` 補完モジュール（`server/database/burst_repair.py`）とスキャン/起動/UI/API配線
- [x] 網羅的回帰テスト（`tests/test_burst_mismerge_and_stack.py`）追加と全件テスト合格確認（132件全合格）
- [x] DBバックアップ不具合（接続強制クローズ・API/UI参照不整合・WALヘッダ残留・世代枠分離）の修正と回帰テスト追加
- [x] `walkthrough.md` 作成および `task.md` 完了更新
