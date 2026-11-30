/**
 * Photo Manager - Loome 管理・D&D・フォルダ操作・リネーム機能
 * - 外部写真から Loome へのコピー＆取り込み
 * - 外部VSNドライブ直下への Loome 作成・登録解除
 * - Loome 内でのサブフォルダ作成・リネーム・空フォルダ削除・外部エクスポート
 * - Loome 内写真のサブフォルダ間移動（ポップオーバー・右クリック・左ツリーD&D）
 * - Loome 内写真の単一リネーム＆一括連番リネーム（F2 ショートカット対応）
 */

const storageState = {
  storageRoot: null,         // GET /api/storage/folders で取得した本体 Loome ルートパス
  rootPath: null,            // 本体 Loome ルートパス互換プロパティ
  storageRoots: [],          // 有効な全 Loome ルートパス配列（本体＋接続中外部ドライブ）
  folders: [],               // Loome 内のフォルダ階層リスト
  renamePhotoIds: [],        // リネーム対象の photo_id 配列
  renameLinkId: null,        // 単一リネーム対象の photo_links.id（指定時はピンポイント更新）
  renameFolderPath: null,    // リネーム時のフォルダフィルタスコープ
  renameVolumeSerial: null,  // リネーム時のボリュームシリアルスコープ
  renameMode: 'single',      // 'single' | 'batch'
  singlePhotoExt: '',        // 単一リネーム時の拡張子（例: '.JPG'）
  folderModalMode: 'create', // 'create' | 'rename'
  folderModalTargetPath: '', // 作成時の親パス または リネーム対象パス
  folderModalTargetName: '', // 対象フォルダの表示名
  isExportingFolder: false,  // Loome外部エクスポート中の多重起動防止
};

// 内部写真カードドラッグ中の写真ID配列（外部ファイルドロップオーバーレイとの区別用）
window._draggingPhotoIds = [];

/**
 * 指定パスが Loome（または互換 storage）配下かどうかを判定する
 */
function isStoragePath(path) {
  if (!path) return false;
  const norm = String(path).replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
  const roots = Array.isArray(storageState.storageRoots) && storageState.storageRoots.length > 0
    ? storageState.storageRoots
    : (storageState.storageRoot ? [storageState.storageRoot] : []);
  for (const r of roots) {
    if (!r) continue;
    const rootNorm = String(r).replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
    if (norm === rootNorm || norm.startsWith(rootNorm + '\\')) {
      return true;
    }
  }
  return /(^|\\)(storage|loome)(\\|$)/i.test(norm);
}
window.isStoragePath = isStoragePath;

/**
 * 現在適用中のフォルダフィルタ（folder_exclude は除外）のコンテキストを返す
 */
function getActiveFolderFilterContext() {
  if (typeof state === 'undefined' || !state.currentFilter) return null;
  if (state.currentFilter.type === 'folder' && state.currentFilter.value) {
    return {
      folderPath: state.currentFilter.value,
      volumeSerial: state.currentFilter.volumeSerial || null,
    };
  }
  return null;
}
window.getActiveFolderFilterContext = getActiveFolderFilterContext;

/**
 * 写真オブジェクトが Loome 内の写真かどうかを判定する
 * （案A: フォルダフィルタ中は現在のフォルダ配下リンク自身が Loome 内かのみで判定する）
 */
function isPhotoInStorage(photo) {
  if (!photo) return false;
  const folderCtx = getActiveFolderFilterContext();
  if (folderCtx) {
    if (!isStoragePath(folderCtx.folderPath)) {
      return false;
    }
    const ctxPath = photo.file_path || photo.directory_path || folderCtx.folderPath;
    return isStoragePath(ctxPath);
  }
  if (photo.is_storage === true) return true;
  const filePath = photo.file_path || photo.directory_path || '';
  return isStoragePath(filePath);
}
window.isPhotoInStorage = isPhotoInStorage;

/**
 * ファイル名からベース名（stem）と拡張子（.ext）を分離する
 */
function _splitFilenameExt(filename) {
  const name = String(filename || '');
  const lastDot = name.lastIndexOf('.');
  if (lastDot <= 0) {
    return { stem: name, ext: '' };
  }
  return {
    stem: name.slice(0, lastDot),
    ext: name.slice(lastDot),
  };
}

/**
 * 写真の撮影日時（またはファイル更新日時・現在日時）からローカルタイムの日付・時刻文字列を生成する
 * ※ Date.toISOString() は UTC ズレを起こすため絶対に使用しない
 */
function _formatPhotoLocalDateParts(photo) {
  const raw = photo?.date_taken || photo?.file_modified_at || null;
  let d = null;
  if (raw) {
    // EXIF形式 "YYYY:MM:DD HH:MM:SS" または ISO/SQLite形式 "YYYY-MM-DD HH:MM:SS" をパース
    const cleaned = String(raw).trim().replace(/^(\d{4}):(\d{2}):(\d{2})/, '$1-$2-$3').replace(' ', 'T');
    const parsed = new Date(cleaned);
    if (!isNaN(parsed.getTime())) {
      d = parsed;
    }
  }
  if (!d) {
    d = new Date();
  }
  const yyyy = String(d.getFullYear());
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mi = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  return {
    dateStr: `${yyyy}${mm}${dd}`,
    dateTimeStr: `${yyyy}${mm}${dd}_${hh}${mi}${ss}`,
  };
}

/**
 * 現在選択中の写真を storage 内写真と外部写真に分類して返す
 */
function getSelectedPhotosStorageBreakdown() {
  const selectedIds = Array.from(state.selectedPhotoIds || []);
  const storagePhotos = [];
  const storagePhotoIds = [];
  const externalPhotos = [];
  const externalPhotoIds = [];

  for (const id of selectedIds) {
    const p = typeof findPhotoByIdAnywhere === 'function'
      ? findPhotoByIdAnywhere(id)
      : (typeof getPhotoById === 'function' ? getPhotoById(id) : (state.photos || []).find(item => item.id === id));
    if (!p) continue;
    if (p.is_unlinked) {
      if (!window._lastStorageUnlinkedIds) window._lastStorageUnlinkedIds = [];
      continue;
    }
    if (isPhotoInStorage(p)) {
      storagePhotos.push(p);
      storagePhotoIds.push(p.id);
    } else {
      externalPhotos.push(p);
      externalPhotoIds.push(p.id);
    }
  }

  return {
    totalCount: selectedIds.length,
    storagePhotos,
    storagePhotoIds,
    externalPhotos,
    externalPhotoIds,
  };
}
window.getSelectedPhotosStorageBreakdown = getSelectedPhotosStorageBreakdown;

/**
 * F2 キーやリネーム起動時に、対象となる storage 内写真ID配列を取得する
 * 優先順位:
 *  1. ライトボックス表示中ならその1枚（storage 内の場合）
 *  2. 複数選択中なら選択中の storage 内写真すべて
 *  3. インスペクタ表示中の単一写真（storage 内の場合）
 */
function getTargetStoragePhotoIdsForRename() {
  // 1. ライトボックスが開いている場合は表示中の写真（スタック展開メンバー含む）を最優先
  const lbModal = document.getElementById('lightboxModal');
  if (lbModal && lbModal.style.display !== 'none' && state.currentPhotoIndex >= 0) {
    const lbPhoto = typeof getCurrentLightboxPhoto === 'function'
      ? getCurrentLightboxPhoto()
      : (state.photos || [])[state.currentPhotoIndex];
    if (lbPhoto && isPhotoInStorage(lbPhoto)) {
      return [lbPhoto.id];
    }
  }

  // 2. 複数選択中の写真に storage 内写真がある場合
  if (state.selectedPhotoIds && state.selectedPhotoIds.size > 1) {
    const { storagePhotoIds } = getSelectedPhotosStorageBreakdown();
    if (storagePhotoIds.length > 0) {
      return storagePhotoIds;
    }
  }

  // 3. インスペクタで単一表示中の写真（スタック内サブ写真含む）
  if (state.activeInspectorPhotoId) {
    const activePhoto = typeof findPhotoByIdAnywhere === 'function'
      ? findPhotoByIdAnywhere(state.activeInspectorPhotoId)
      : (state.photos || []).find(p => p.id === state.activeInspectorPhotoId);
    if (activePhoto && isPhotoInStorage(activePhoto)) {
      return [activePhoto.id];
    }
  }

  // 4. 単一選択中の写真フォールバック
  const { storagePhotoIds } = getSelectedPhotosStorageBreakdown();
  if (storagePhotoIds.length > 0) {
    return storagePhotoIds;
  }

  return [];
}

/* ==========================================================================
   /api/storage/folders 取得 & フォルダリスト描画
   ========================================================================== */

/**
 * Loome 内のフォルダ階層一覧をサーバーから取得してキャッシュを更新する
 */
async function fetchStorageFolders() {
  try {
    const res = await fetch('/api/storage/folders');
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    if (data.storage_root) {
      storageState.storageRoot = data.storage_root;
      storageState.rootPath = data.storage_root;
    }
    if (Array.isArray(data.storage_roots)) {
      storageState.storageRoots = data.storage_roots;
    } else if (data.storage_root) {
      storageState.storageRoots = [data.storage_root];
    }
    storageState.folders = Array.isArray(data.folders) ? data.folders : [];
    return storageState.folders;
  } catch (err) {
    console.warn('Loome フォルダ一覧の取得に失敗しました:', err);
    return storageState.folders || [];
  }
}
window.fetchStorageFolders = fetchStorageFolders;

/* ==========================================================================
   選択状態に応じた右クリックメニュー出し分け（小窓ピッカー起動）
   ========================================================================== */

/**
 * 写真の右クリックコンテキストメニューにおける Loome 関連項目（コピー・移動・リネーム）の表示を更新する
 */
function updateStorageContextMenu() {
  const { storagePhotoIds, externalPhotoIds } = getSelectedPhotosStorageBreakdown();
  const isEn = typeof currentLang !== 'undefined' && currentLang === 'en';

  const moveItem = document.getElementById('contextMenuStorageMoveItem');
  const moveLabel = document.getElementById('contextMenuStorageMoveLabel');
  const renameItem = document.getElementById('contextMenuStorageRenameItem');
  const renameLabel = document.getElementById('contextMenuStorageRenameLabel');
  const importItem = document.getElementById('contextMenuStorageImportItem');
  const importLabel = document.getElementById('contextMenuStorageImportLabel');
  const topDivider = document.getElementById('contextMenuStorageTopDivider');
  const sectionCaption = document.getElementById('contextMenuStorageCaption');

  let anyStorageItemVisible = false;

  if (moveItem) {
    if (storagePhotoIds.length > 0) {
      moveItem.style.display = '';
      anyStorageItemVisible = true;
      if (moveLabel) {
        moveLabel.textContent = isEn ? 'Move within Loome...' : 'Loome内で移動...';
      }
    } else {
      moveItem.style.display = 'none';
    }
  }

  if (renameItem) {
    if (storagePhotoIds.length > 0) {
      renameItem.style.display = '';
      anyStorageItemVisible = true;
      if (renameLabel) {
        if (storagePhotoIds.length === 1) {
          renameLabel.textContent = isEn ? 'Rename File (F2)' : 'ファイル名を変更 (F2)';
        } else {
          renameLabel.textContent = isEn ? 'Batch Sequential Rename... (F2)' : '一括連番リネーム... (F2)';
        }
      }
    } else {
      renameItem.style.display = 'none';
    }
  }

  if (importItem) {
    const hasLinkedSelection = externalPhotoIds.length > 0 || storagePhotoIds.length > 0;
    if (hasLinkedSelection) {
      importItem.style.display = '';
      anyStorageItemVisible = true;
      if (importLabel) {
        importLabel.textContent = isEn ? 'Copy to Loome...' : 'Loomeへコピー...';
      }
    } else {
      importItem.style.display = 'none';
    }
  }

  if (topDivider) {
    topDivider.style.display = anyStorageItemVisible ? '' : 'none';
  }
  if (sectionCaption) {
    sectionCaption.style.display = anyStorageItemVisible ? '' : 'none';
    sectionCaption.textContent = isEn ? '📦 Loome Storage' : '📦 Loome 保管庫操作';
  }
}
window.updateStorageContextMenu = updateStorageContextMenu;

/* ==========================================================================
   storage へのインポート & storage 内でのフォルダ間移動
   ========================================================================== */

/**
 * storage ファイル操作中に /api/storage/status をポーリングして統合アクティビティ・ドックへ進捗を表示するヘルパー
 */
async function _withStorageProgressPolling(initialTitle, initialTotal, initialDetail, taskFn) {
  let pollTimer = null;
  let isPollingActive = true;
  if (typeof setGlobalActivity === 'function') {
    setGlobalActivity('storage', {
      title: initialTitle,
      countText: initialTotal > 0 ? `0 / ${initialTotal.toLocaleString()} 枚` : '',
      percent: initialTotal > 0 ? 0 : null,
      filename: initialDetail || '',
      indeterminate: initialTotal <= 0,
    });
    pollTimer = setInterval(async () => {
      if (!isPollingActive) return;
      try {
        const res = await fetch('/api/storage/status');
        if (!isPollingActive || !res.ok) return;
        const st = await res.json();
        if (!isPollingActive || !st || !st.is_running) return;
        const tot = Number(st.total || 0);
        const cur = Number(st.current || 0);
        const pct = typeof st.percent === 'number' ? st.percent : (tot > 0 ? Math.round((cur / tot) * 100) : null);
        setGlobalActivity('storage', {
          title: st.title || initialTitle,
          countText: tot > 0 ? `${cur.toLocaleString()} / ${tot.toLocaleString()} 枚` : '',
          percent: tot > 0 ? pct : null,
          filename: st.current_file || initialDetail || '',
          indeterminate: tot <= 0,
        });
      } catch (_) {}
    }, 180);
  }
  try {
    return await taskFn();
  } finally {
    isPollingActive = false;
    if (pollTimer) clearInterval(pollTimer);
    if (typeof clearGlobalActivity === 'function') {
      clearGlobalActivity('storage');
    }
  }
}
window._withStorageProgressPolling = _withStorageProgressPolling;

/**
 * 外部写真を Loome 指定フォルダへコピー＆インポートする
 */
async function importPhotosToStorage(photoIds, destination, displayName = '') {
  const ids = Array.isArray(photoIds) ? photoIds : [];
  if (ids.length === 0) {
    if (typeof showToast === 'function') showToast('コピーする写真が選択されていません', 'info');
    return;
  }
  const linkPart = typeof partitionPhotosByLinkStatus === 'function'
    ? partitionPhotosByLinkStatus(ids)
    : { linkedIds: ids, unlinkedIds: [] };
  const skippedUnlinkedCount = linkPart.unlinkedIds.length;
  if (linkPart.linkedIds.length === 0) {
    if (typeof showToast === 'function') {
      showToast('リンク情報なしの写真は実体ファイルがないため Loome へコピーできません', 'warning', 3500);
    }
    return;
  }
  ids.splice(0, ids.length, ...linkPart.linkedIds);

  if (typeof closeContextMenu === 'function') closeContextMenu();

  try {
    const data = await _withStorageProgressPolling(
      t('storage.importing', '写真をコピー取り込み中...'),
      ids.length,
      displayName || destination || 'Loome',
      async () => {
        const res = await fetch('/api/storage/import-photos', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            photo_ids: ids,
            destination: destination || '',
          }),
        });
        const json = await res.json();
        if (!res.ok) {
          throw new Error(json.detail || 'Loome へのコピーに失敗しました');
        }
        return json;
      }
    );

    const destLabel = displayName || data.destination_name || 'Loome';
    const importedCount = Number(data.imported_count || 0);
    const skippedCount = Number(data.skipped_count || 0);
    const skipMsg = skippedCount > 0 ? `（重複スキップ: ${skippedCount}枚）` : '';
    const unlinkedSkipMsg = skippedUnlinkedCount > 0 ? `（実体のない ${skippedUnlinkedCount} 枚はスキップしました）` : '';
    if (typeof showToast === 'function') {
      showToast(`${importedCount}枚の写真を「${destLabel}」へコピーしました${skipMsg}${unlinkedSkipMsg}`, 'success', 4200);
    }

    if (typeof clearSelection === 'function' && state.selectedPhotoIds && state.selectedPhotoIds.size > 0) {
      clearSelection();
    }

    // フォルダ一覧・左ツリー・写真一覧・集計を最新化
    await fetchStorageFolders();
    if (typeof refreshFolderTree === 'function') {
      await refreshFolderTree();
    }
    if (typeof fetchPhotos === 'function') {
      await fetchPhotos();
    }
    Promise.all([
      typeof fetchFolders === 'function' ? fetchFolders() : Promise.resolve(),
      typeof fetchTimeline === 'function' ? fetchTimeline() : Promise.resolve(),
      typeof fetchCameras === 'function' ? fetchCameras() : Promise.resolve(),
      typeof fetchDuplicatesCount === 'function' ? fetchDuplicatesCount() : Promise.resolve(),
    ]).catch(() => {});
  } catch (err) {
    console.error('Loome コピーエラー:', err);
    if (typeof showToast === 'function') {
      showToast(`${err.message || 'Loome へのコピーに失敗しました'}`, 'error', 4000);
    }
  }
}
window.importPhotosToStorage = importPhotosToStorage;

/**
 * 選択中の外部写真を Loome へインポートする
 */
async function executeStorageImportFromSelection(destination, displayName = '') {
  const { externalPhotoIds, storagePhotoIds } = getSelectedPhotosStorageBreakdown();
  const linkPart = typeof partitionPhotosByLinkStatus === 'function'
    ? partitionPhotosByLinkStatus(state.selectedPhotoIds || [])
    : { linkedIds: [], unlinkedIds: [] };
  const baseIds = externalPhotoIds.length > 0 ? externalPhotoIds : storagePhotoIds;
  const targetIds = [...baseIds, ...linkPart.unlinkedIds];
  await importPhotosToStorage(targetIds, destination, displayName);
}

/**
 * Loome 内の写真を別サブフォルダへ移動する
 */
async function movePhotosInStorage(photoIds, destination, displayName = '') {
  const ids = Array.isArray(photoIds) ? photoIds : [];
  if (ids.length === 0) {
    if (typeof showToast === 'function') showToast('移動する Loome 内の写真が選択されていません', 'info');
    return;
  }

  if (typeof closeContextMenu === 'function') closeContextMenu();

  try {
    const data = await _withStorageProgressPolling(
      t('storage.moving', '写真を移動中...'),
      ids.length,
      displayName || destination || 'Loome',
      async () => {
        const res = await fetch('/api/storage/move-photos', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            photo_ids: ids,
            destination: destination || '',
          }),
        });
        const json = await res.json();
        if (!res.ok) {
          throw new Error(json.detail || 'Loome 内の移動に失敗しました');
        }
        return json;
      }
    );

    const destLabel = displayName || data.destination_name || 'Loome';
    const movedCount = Number(data.moved_count || 0);
    const skippedCount = Number(data.skipped_count || 0);
    const skipMsg = skippedCount > 0 ? `（スキップ: ${skippedCount}枚）` : '';

    if (typeof showToast === 'function') {
      showToast(`${movedCount}枚の写真を「${destLabel}」へ移動しました${skipMsg}`, 'success', 3500);
    }

    if (typeof clearSelection === 'function' && state.selectedPhotoIds && state.selectedPhotoIds.size > 0) {
      clearSelection();
    }

    await fetchStorageFolders();
    if (typeof refreshFolderTree === 'function') {
      await refreshFolderTree();
    }
    if (typeof fetchPhotos === 'function') {
      await fetchPhotos();
    }
    Promise.all([
      typeof fetchFolders === 'function' ? fetchFolders() : Promise.resolve(),
      typeof fetchTimeline === 'function' ? fetchTimeline() : Promise.resolve(),
    ]).catch(() => {});
  } catch (err) {
    console.error('Loome 移動エラー:', err);
    if (typeof showToast === 'function') {
      showToast(`${err.message || 'Loome 内の移動に失敗しました'}`, 'error', 4000);
    }
  }
}
window.movePhotosInStorage = movePhotosInStorage;

/**
 * 選択中の Loome 写真を指定フォルダへ移動する
 */
async function executeStorageMoveFromSelection(destination, displayName = '') {
  const { storagePhotoIds } = getSelectedPhotosStorageBreakdown();
  const targetIds = storagePhotoIds.length > 0 ? storagePhotoIds : Array.from(state.selectedPhotoIds || []);
  await movePhotosInStorage(targetIds, destination, displayName);
}

/**
 * 左サイドバーの Loome フォルダへ写真カードがドラッグ＆ドロップされた際の処理
 * - Loome 内の写真なら「移動 (move-photos)」
 * - 外部フォルダの写真なら「インポート (import-photos)」
 */
async function handleDropPhotosToStorageFolder(targetPath, targetName, explicitPhotoIds = null) {
  const rawIds = (Array.isArray(explicitPhotoIds) && explicitPhotoIds.length > 0)
    ? explicitPhotoIds
    : (Array.isArray(window._draggingPhotoIds) && window._draggingPhotoIds.length > 0)
      ? window._draggingPhotoIds
      : Array.from(state.selectedPhotoIds || []);

  window._draggingPhotoIds = [];
  if (rawIds.length === 0) return;

  const storageIds = [];
  const externalIds = [];
  const linkPart = typeof partitionPhotosByLinkStatus === 'function'
    ? partitionPhotosByLinkStatus(rawIds)
    : { linkedIds: rawIds, unlinkedIds: [] };
  if (linkPart.linkedIds.length === 0) {
    if (typeof showToast === 'function') {
      showToast('リンク情報なしの写真は実体ファイルがないため Loome へコピー・移動できません', 'warning', 3500);
    }
    return;
  }
  for (const id of rawIds) {
    const numId = Number(id);
    const p = typeof findPhotoByIdAnywhere === 'function'
      ? findPhotoByIdAnywhere(numId)
      : (state.photos || []).find(item => item.id === numId);
    if (p && !p.is_unlinked && isPhotoInStorage(p)) {
      storageIds.push(numId);
    } else if (numId) {
      externalIds.push(numId);
    }
  }

  if (storageIds.length > 0) {
    await movePhotosInStorage(storageIds, targetPath, targetName);
  }
  if (externalIds.length > 0) {
    await importPhotosToStorage(externalIds, targetPath, targetName);
  }
}
window.handleDropPhotosToStorageFolder = handleDropPhotosToStorageFolder;

/**
 * エクスプローラーで Loome フォルダを開く
 */
async function openStorageFolderInExplorer(targetPath = '') {
  if (typeof closeContextMenu === 'function') closeContextMenu();

  let pathToOpen = targetPath || storageState.storageRoot || '';
  if (!pathToOpen) {
    await fetchStorageFolders();
    pathToOpen = storageState.storageRoot || '';
  }
  if (!pathToOpen) {
    if (typeof showToast === 'function') showToast('Loome フォルダのパスを取得できませんでした', 'error');
    return;
  }

  try {
    const res = await fetch('/api/open-folder', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ folder_path: pathToOpen }),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.detail || 'フォルダを開けませんでした');
    }
    if (typeof window.markExternalFolderOpened === 'function') {
      window.markExternalFolderOpened(pathToOpen);
    }
    if (typeof showToast === 'function') {
      showToast('エクスプローラーで Loome フォルダを開きました', 'info', 2000);
    }
  } catch (err) {
    console.error('Loome フォルダオープンエラー:', err);
    if (typeof showToast === 'function') {
      showToast(`${err.message || 'フォルダを開けませんでした'}`, 'error');
    }
  }
}
window.openStorageFolderInExplorer = openStorageFolderInExplorer;

/* ==========================================================================
   Loome フォルダ操作（サブフォルダ作成・リネーム・エクスポート・空削除）
   ========================================================================== */

/**
 * サブフォルダ作成 または フォルダ名変更モーダルを開く（モーダルが無い場合は prompt フォールバック）
 */
function openStorageFolderModal(mode, targetPath, currentName = '') {
  if (typeof closeFolderContextMenu === 'function') closeFolderContextMenu();

  storageState.folderModalMode = mode;
  storageState.folderModalTargetPath = targetPath || '';
  storageState.folderModalTargetName = currentName || '';

  const modal = document.getElementById('storageFolderModal');
  const titleEl = document.getElementById('storageFolderModalTitle');
  const subtitleEl = document.getElementById('storageFolderModalSubtitle');
  const labelEl = document.getElementById('storageFolderInputLabel');
  const inputEl = document.getElementById('storageFolderNameInput');
  const submitBtn = document.getElementById('storageFolderSubmitBtn');

  if (!modal || !inputEl) {
    // フォールバック: ブラウザ標準 prompt
    if (mode === 'create') {
      const name = window.prompt(`「${currentName || 'Loome'}」内に作成する新しいサブフォルダ名を入力してください:`, '');
      if (name && name.trim()) {
        submitCreateStorageSubfolder(targetPath, name.trim());
      }
    } else if (mode === 'rename') {
      const name = window.prompt('新しいフォルダ名を入力してください:', currentName || '');
      if (name && name.trim() && name.trim() !== currentName) {
        submitRenameStorageFolder(targetPath, name.trim());
      }
    }
    return;
  }

  if (mode === 'create') {
    if (titleEl) titleEl.textContent = '新規サブフォルダを作成';
    if (subtitleEl) subtitleEl.textContent = `親フォルダ: ${currentName || 'Loome (直下)'}`;
    if (labelEl) labelEl.textContent = '新しいサブフォルダ名';
    inputEl.value = '';
    inputEl.placeholder = '例: 2026_北海道旅行, セレクト済み...';
    if (submitBtn) submitBtn.textContent = '作成する';
  } else {
    if (titleEl) titleEl.textContent = 'フォルダ名を変更';
    if (subtitleEl) subtitleEl.textContent = `現在のフォルダ名: ${currentName}`;
    if (labelEl) labelEl.textContent = '新しいフォルダ名';
    inputEl.value = currentName || '';
    inputEl.placeholder = '新しいフォルダ名を入力...';
    if (submitBtn) submitBtn.textContent = '変更を保存';
  }

  modal.style.display = 'flex';
  setTimeout(() => {
    inputEl.focus();
    inputEl.select();
  }, 40);
}
window.openStorageFolderModal = openStorageFolderModal;

function closeStorageFolderModal() {
  const modal = document.getElementById('storageFolderModal');
  if (modal) modal.style.display = 'none';
}
window.closeStorageFolderModal = closeStorageFolderModal;

/**
 * サブフォルダ作成APIを実行する (POST /api/storage/folders)
 */
async function submitCreateStorageSubfolder(parentPath, folderName) {
  const trimmed = String(folderName || '').trim();
  if (!trimmed) {
    if (typeof showToast === 'function') showToast('フォルダ名を入力してください', 'info');
    return null;
  }

  try {
    const res = await fetch('/api/storage/folders', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        parent_path: parentPath || null,
        folder_name: trimmed,
      }),
    });
    const data = await res.json();
    if (!res.ok) {
      throw new Error(data.detail || 'サブフォルダの作成に失敗しました');
    }

    closeStorageFolderModal();
    if (typeof showToast === 'function') {
      showToast(`サブフォルダ「${data.folder?.name || trimmed}」を作成しました`, 'success', 3000);
    }

    await fetchStorageFolders();
    // 作成したサブフォルダがツリー上で即見えるよう、親ノード（storage ルート等）を展開状態にする
    if (typeof folderTreeState !== 'undefined' && folderTreeState && folderTreeState.expanded && storageState.rootPath) {
      const targetParent = parentPath || storageState.rootPath;
      const scKey = `sc|${String(targetParent).replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase()}`;
      if (!folderTreeState.expanded.has(scKey)) {
        folderTreeState.expanded.set(scKey, {
          key: scKey,
          scope: 'sc',
          path: targetParent,
          serialMode: 'any',
          volumeSerial: null,
          isOffline: false,
          isStorage: true,
        });
      }
    }
    if (typeof refreshFolderTree === 'function') {
      await refreshFolderTree();
    }
    return data.folder || { name: trimmed, path: parentPath ? `${parentPath}\\${trimmed}` : trimmed };
  } catch (err) {
    console.error('サブフォルダ作成エラー:', err);
    if (typeof showToast === 'function') {
      showToast(`${err.message || 'サブフォルダの作成に失敗しました'}`, 'error', 4000);
    }
    return null;
  }
}
window.submitCreateStorageSubfolder = submitCreateStorageSubfolder;

/**
 * サブフォルダ名変更APIを実行する (PUT /api/storage/folders/rename)
 */
async function submitRenameStorageFolder(folderPath, newName) {
  const trimmed = String(newName || '').trim();
  if (!trimmed) {
    if (typeof showToast === 'function') showToast('新しいフォルダ名を入力してください', 'info');
    return;
  }

  try {
    const res = await fetch('/api/storage/folders/rename', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        folder_path: folderPath,
        new_name: trimmed,
      }),
    });
    const data = await res.json();
    if (!res.ok) {
      throw new Error(data.detail || 'フォルダ名の変更に失敗しました');
    }

    closeStorageFolderModal();
    if (typeof showToast === 'function') {
      showToast(`フォルダ名を「${data.new_name || trimmed}」に変更しました`, 'success', 3500);
    }

    // 現在表示中のフォルダ（またはその配下サブフォルダ）がリネーム対象だった場合はフィルタパス・タイトルを更新
    if (state.currentFilter && (state.currentFilter.type === 'folder' || state.currentFilter.type === 'folder_exclude') && data.old_path && data.new_path) {
      const curNorm = String(state.currentFilter.value || '').replace(/\//g, '\\').replace(/\\+$/, '');
      const oldNorm = String(data.old_path).replace(/\//g, '\\').replace(/\\+$/, '');
      const newNorm = String(data.new_path).replace(/\//g, '\\').replace(/\\+$/, '');
      if (curNorm.toLowerCase() === oldNorm.toLowerCase()) {
        state.currentFilter.value = newNorm;
        const newTitle = state.currentFilter.type === 'folder_exclude'
          ? `除外: ${data.new_name || trimmed}`
          : `${data.new_name || trimmed}`;
        state.currentFilter.label = newTitle;
        state.currentFilter.titleText = newTitle;
        if (elements.viewTitle) elements.viewTitle.textContent = newTitle;
      } else if (curNorm.toLowerCase().startsWith(oldNorm.toLowerCase() + '\\')) {
        const suffix = curNorm.slice(oldNorm.length);
        state.currentFilter.value = newNorm + suffix;
      }
    }

    await fetchStorageFolders();
    // 展開中だったフォルダがリネームされた場合、expanded Map のキーも新パスへ移行
    if (typeof folderTreeState !== 'undefined' && folderTreeState && folderTreeState.expanded && data.old_path && data.new_path) {
      const oldPrefix = String(data.old_path).replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
      const newPrefix = String(data.new_path).replace(/\//g, '\\').replace(/\\+$/, '');
      const updates = [];
      for (const [k, info] of folderTreeState.expanded.entries()) {
        const pNorm = String(info.path || '').replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
        if (pNorm === oldPrefix || pNorm.startsWith(oldPrefix + '\\')) {
          const suffix = String(info.path || '').replace(/\//g, '\\').replace(/\\+$/, '').slice(oldPrefix.length);
          const updatedPath = newPrefix + suffix;
          const updatedKey = `${info.scope || 'sc'}|${updatedPath.toLowerCase()}`;
          updates.push({ oldKey: k, newKey: updatedKey, info: { ...info, key: updatedKey, path: updatedPath } });
        }
      }
      updates.forEach(u => {
        folderTreeState.expanded.delete(u.oldKey);
        folderTreeState.expanded.set(u.newKey, u.info);
      });
    }
    if (typeof refreshFolderTree === 'function') {
      await refreshFolderTree();
    }
    if (typeof fetchPhotos === 'function') {
      await fetchPhotos();
    }
    if (typeof updateViewHeader === 'function') {
      updateViewHeader();
    }
    if (state.isInspectorOpen && typeof updateInspectorView === 'function') {
      updateInspectorView();
    }
  } catch (err) {
    console.error('フォルダリネームエラー:', err);
    if (typeof showToast === 'function') {
      showToast(`${err.message || 'フォルダ名の変更に失敗しました'}`, 'error', 4000);
    }
  }
}
window.submitRenameStorageFolder = submitRenameStorageFolder;

/**
 * Loome フォルダを外部へ丸ごとエクスポートする (POST /api/storage/export-folder)
 */
async function exportStorageFolderToExternal(folderPath, folderName = '') {
  if (storageState.isExportingFolder) return;
  if (typeof closeFolderContextMenu === 'function') closeFolderContextMenu();

  storageState.isExportingFolder = true;
  if (typeof showToast === 'function') {
    showToast(`「${folderName || 'Loome'}」の書き出し先フォルダを選択してください...`, 'info', 2500);
  }

  try {
    const pickRes = await fetch('/api/export/pick-folder', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ initial_dir: null }),
    });
    const pickData = pickRes.ok ? await pickRes.json() : {};
    const selectedDest = pickData && pickData.selected_path ? String(pickData.selected_path).trim() : '';
    if (!selectedDest) {
      if (typeof showToast === 'function') {
        showToast('フォルダのエクスポートをキャンセルしました', 'info', 2200);
      }
      return;
    }

    const data = await _withStorageProgressPolling(
      t('storage.exporting', '外部フォルダへエクスポート中...'),
      0,
      folderName || 'Loome',
      async () => {
        const res = await fetch('/api/storage/export-folder', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            folder_path: folderPath,
            destination_dir: selectedDest,
            open_after: true,
          }),
        });
        const json = await res.json();
        if (!res.ok) {
          throw new Error(json.detail || 'フォルダのエクスポートに失敗しました');
        }
        return json;
      }
    );

    if (data.status === 'cancelled') {
      if (typeof showToast === 'function') {
        showToast('フォルダのエクスポートをキャンセルしました', 'info', 2500);
      }
      return;
    }

    if (typeof showToast === 'function') {
      showToast(`${data.exported_files || 0}個のファイルを「${data.exported_path || selectedDest}」へエクスポートしました`, 'success', 4500);
    }
  } catch (err) {
    console.error('Loome フォルダエクスポートエラー:', err);
    if (typeof showToast === 'function') {
      showToast(`${err.message || 'フォルダのエクスポートに失敗しました'}`, 'error', 4000);
    }
  } finally {
    storageState.isExportingFolder = false;
  }
}
window.exportStorageFolderToExternal = exportStorageFolderToExternal;

/**
 * 空の Loome サブフォルダを削除する (DELETE /api/storage/folders)
 */
async function deleteEmptyStorageFolder(folderPath, folderName = '') {
  if (typeof closeFolderContextMenu === 'function') closeFolderContextMenu();
  if (!folderPath) return;

  const ok = typeof showConfirmModal === 'function'
    ? await showConfirmModal({
        title: '空フォルダの削除',
        subtitle: 'Loome 内の空サブフォルダ削除',
        icon: 'trash',
        headingPrefix: '空のサブフォルダ',
        targetName: folderName || folderPath,
        headingSuffix: 'を削除しますか？',
        subPath: folderPath,
        descriptionLines: [
          '※ フォルダ内に写真がある場合は削除されません。',
        ],
        confirmText: '削除する',
        confirmVariant: 'danger',
      })
    : window.confirm(`空のサブフォルダ「${folderName || folderPath}」を削除しますか？\n（※フォルダ内に写真がある場合は削除されません）`);
  if (!ok) return;

  try {
    const res = await fetch('/api/storage/folders', {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ folder_path: folderPath }),
    });
    const data = await res.json();
    if (!res.ok) {
      throw new Error(data.detail || '空フォルダの削除に失敗しました');
    }

    if (typeof showToast === 'function') {
      showToast(`空フォルダ「${folderName || ''}」を削除しました`, 'success', 3000);
    }

    // 削除したフォルダを表示中だった場合は全写真表示へ戻す
    if (state.currentFilter && state.currentFilter.type === 'folder') {
      const curNorm = String(state.currentFilter.value || '').replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
      const delNorm = String(folderPath).replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
      if (curNorm === delNorm) {
        if (typeof setFilter === 'function') {
          setFilter('all', null, 'すべての写真');
        }
      }
    }

    await fetchStorageFolders();
    if (typeof folderTreeState !== 'undefined' && folderTreeState && folderTreeState.expanded) {
      const delKey = `sc|${String(folderPath).replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase()}`;
      folderTreeState.expanded.delete(delKey);
    }
    if (typeof refreshFolderTree === 'function') {
      await refreshFolderTree();
    }
  } catch (err) {
    console.error('Loome フォルダ削除エラー:', err);
    if (typeof showToast === 'function') {
      showToast(`${err.message || 'フォルダの削除に失敗しました'}`, 'error', 4000);
    }
  }
}
window.deleteEmptyStorageFolder = deleteEmptyStorageFolder;

/**
 * 接続中の外部ボリューム（ドライブ）直下に Loome (<ドライブ>:\Loome) を作成・登録する
 */
async function createLoomeOnVolume(volumeSerial, driveLetter = '', displayName = '') {
  if (typeof closeFolderContextMenu === 'function') closeFolderContextMenu();
  const vsn = String(volumeSerial || '').trim().toUpperCase();
  if (!vsn) {
    if (typeof showToast === 'function') showToast('ドライブのボリュームシリアル番号が取得できません', 'error');
    return null;
  }

  const cleanDrive = String(driveLetter || '').trim().replace(/[\\/]+$/, '');
  const loomePathPreview = cleanDrive ? `${cleanDrive}\\Loome` : 'ドライブ直下の Loome';
  const targetTitle = displayName || cleanDrive || vsn;

  const ok = typeof showConfirmModal === 'function'
    ? await showConfirmModal({
        title: 'Loome を作成',
        subtitle: 'ドライブ直下にポータブル整理領域を作成',
        icon: 'folder',
        headingPrefix: 'ドライブ',
        targetName: targetTitle,
        headingSuffix: 'に Loome を作成しますか？',
        subPath: loomePathPreview,
        descriptionLines: [
          `「${loomePathPreview}」フォルダを作成し、左サイドバー先頭に「📦 Loome」ショートカットとして登録します。`,
          '本体の Loome と同様に、ドラッグ＆ドロップでのコピー・移動や F2 リネーム・サブフォルダ管理が行えます。',
        ],
        confirmText: 'Loome を作成',
        confirmVariant: 'primary',
      })
    : true;
  if (!ok) return null;

  try {
    const res = await fetch(`/api/volumes/${encodeURIComponent(vsn)}/loome`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ drive_letter: cleanDrive || null }),
    });
    const data = await res.json();
    if (!res.ok) {
      throw new Error(data.detail || 'Loome の作成に失敗しました');
    }

    if (typeof showToast === 'function') {
      showToast(`「${data.loome_path || loomePathPreview}」を Loome として登録しました`, 'success', 4000);
    }

    await fetchStorageFolders();
    if (typeof refreshFolderTree === 'function') {
      await refreshFolderTree();
    }
    const mediaModal = document.getElementById('managedMediaModal');
    if (mediaModal && mediaModal.style.display !== 'none' && typeof openManagedMediaModal === 'function') {
      await openManagedMediaModal();
    }
    return data;
  } catch (err) {
    console.error('外部ドライブ Loome 作成エラー:', err);
    if (typeof showToast === 'function') {
      showToast(`${err.message || 'Loome の作成に失敗しました'}`, 'error', 4000);
    }
    return null;
  }
}
window.createLoomeOnVolume = createLoomeOnVolume;

/**
 * 外部ボリュームの Loome 登録を解除する（実フォルダや中の写真は削除しない）
 */
async function removeLoomeFromVolume(volumeSerial, displayName = '') {
  if (typeof closeFolderContextMenu === 'function') closeFolderContextMenu();
  const vsn = String(volumeSerial || '').trim().toUpperCase();
  if (!vsn) return false;

  const targetTitle = displayName || vsn;
  const ok = typeof showConfirmModal === 'function'
    ? await showConfirmModal({
        title: 'Loome 登録の解除',
        subtitle: '左サイドバーのショートカットから解除',
        icon: 'unlink',
        headingPrefix: '',
        targetName: targetTitle,
        headingSuffix: 'の Loome 登録を解除しますか？',
        descriptionLines: [
          '左サイドバー先頭のショートカット表示を解除します。',
          '※ ドライブ内の Loome フォルダおよび写真ファイル自体は削除されません。',
        ],
        confirmText: '登録を解除',
        confirmVariant: 'danger',
      })
    : true;
  if (!ok) return false;

  try {
    const res = await fetch(`/api/volumes/${encodeURIComponent(vsn)}/loome`, {
      method: 'DELETE',
    });
    const data = await res.json();
    if (!res.ok) {
      throw new Error(data.detail || 'Loome 登録の解除に失敗しました');
    }

    if (typeof showToast === 'function') {
      showToast(`「${targetTitle}」の Loome 登録を解除しました`, 'info', 3000);
    }

    await fetchStorageFolders();
    if (typeof refreshFolderTree === 'function') {
      await refreshFolderTree();
    }
    const mediaModal = document.getElementById('managedMediaModal');
    if (mediaModal && mediaModal.style.display !== 'none' && typeof openManagedMediaModal === 'function') {
      await openManagedMediaModal();
    }
    return true;
  } catch (err) {
    console.error('外部ドライブ Loome 解除エラー:', err);
    if (typeof showToast === 'function') {
      showToast(`${err.message || 'Loome 登録の解除に失敗しました'}`, 'error', 4000);
    }
    return false;
  }
}
window.removeLoomeFromVolume = removeLoomeFromVolume;

/* ==========================================================================
   写真ファイル名変更モーダル（単一リネーム ＆ 一括連番リネーム）+ F2 ショートカット
   ========================================================================== */

/**
 * 単一リネーム または 一括連番リネームモーダルを開く
 * @param {number[]=} explicitPhotoIds 明示的に指定された写真IDリスト（省略時は現在の選択/表示から自動判定）
 */
function openStorageRenameModal(explicitPhotoIds = null) {
  if (typeof closeContextMenu === 'function') closeContextMenu();

  let targetIds = [];
  if (Array.isArray(explicitPhotoIds) && explicitPhotoIds.length > 0) {
    targetIds = explicitPhotoIds.filter(id => {
      const p = typeof findPhotoByIdAnywhere === 'function'
        ? findPhotoByIdAnywhere(id)
        : (state.photos || []).find(item => item.id === id);
      return p ? isPhotoInStorage(p) : true;
    });
  } else {
    targetIds = getTargetStoragePhotoIdsForRename();
  }

  if (targetIds.length === 0) {
    if (typeof showToast === 'function') {
      showToast('Loome 内の写真のみファイル名を変更できます', 'info', 3000);
    }
    return;
  }

  const folderCtx = getActiveFolderFilterContext();
  storageState.renamePhotoIds = targetIds;
  storageState.renameFolderPath = folderCtx ? folderCtx.folderPath : null;
  storageState.renameVolumeSerial = folderCtx ? folderCtx.volumeSerial : null;
  storageState.renameLinkId = null;

  const modal = document.getElementById('storageRenameModal');
  const singleSection = document.getElementById('storageRenameSingleSection');
  const batchSection = document.getElementById('storageRenameBatchSection');
  const titleEl = document.getElementById('storageRenameModalTitle');
  const subtitleEl = document.getElementById('storageRenameModalSubtitle');
  const submitBtn = document.getElementById('storageRenameSubmitBtn');

  if (targetIds.length === 1) {
    // 単一写真リネームモード
    storageState.renameMode = 'single';
    const photo = typeof findPhotoByIdAnywhere === 'function'
      ? findPhotoByIdAnywhere(targetIds[0])
      : (state.photos || []).find(p => p.id === targetIds[0]);
    const activeLinkId = photo?.matched_link_id
      || (Array.isArray(photo?.duplicates) && photo.duplicates[0]?.link_id)
      || null;
    storageState.renameLinkId = activeLinkId ? Number(activeLinkId) : null;

    const currentFilename = photo?.file_name || photo?.filename || (photo?.file_path ? photo.file_path.split(/[\\/]/).pop() : '');
    const { stem, ext } = _splitFilenameExt(currentFilename);
    storageState.singlePhotoExt = ext;
    const rawFileDir = photo?.file_path ? photo.file_path.replace(/[\\/][^\\/]+$/, '') : '';
    const targetDirLabel = photo?.directory_path || rawFileDir || storageState.renameFolderPath || '';

    if (!modal) {
      // フォールバック: prompt
      const newStem = window.prompt(`新しいファイル名を入力してください（拡張子 ${ext} は自動付与）:`, stem);
      if (newStem && newStem.trim() && (newStem.trim() + ext) !== currentFilename) {
        submitSinglePhotoRename(targetIds[0], newStem.trim() + ext);
      }
      return;
    }

    if (titleEl) titleEl.textContent = 'ファイル名を変更';
    if (subtitleEl) {
      subtitleEl.textContent = targetDirLabel
        ? `対象フォルダ: ${targetDirLabel}（Enter で確定）`
        : 'Loome 内の写真ファイル名を変更します（Enter で確定）';
    }
    if (singleSection) singleSection.style.display = 'block';
    if (batchSection) batchSection.style.display = 'none';
    if (submitBtn) submitBtn.textContent = '変更を保存 (Enter)';

    const currentNameEl = document.getElementById('storageRenameCurrentName');
    const singleInput = document.getElementById('storageRenameSingleInput');
    const extBadge = document.getElementById('storageRenameExtBadge');

    if (currentNameEl) currentNameEl.textContent = currentFilename || '-';
    if (extBadge) extBadge.textContent = ext || '';
    if (singleInput) {
      singleInput.value = stem;
    }

    modal.style.display = 'flex';
    setTimeout(() => {
      if (singleInput) {
        singleInput.focus();
        singleInput.select();
      }
    }, 40);
  } else {
    // 複数写真の一括連番リネームモード
    storageState.renameMode = 'batch';

    if (!modal) {
      const prefix = window.prompt(`${targetIds.length}枚の写真を一括連番リネームします。接頭辞（空欄で撮影日付）を入力してください:`, '');
      if (prefix !== null) {
        const rule = prefix.trim() ? 'custom_seq' : 'date_seq';
        submitBatchPhotoRename(targetIds, rule, prefix.trim(), 1);
      }
      return;
    }

    if (titleEl) titleEl.textContent = `一括連番リネーム（${targetIds.length}枚）`;
    if (subtitleEl) {
      subtitleEl.textContent = storageState.renameFolderPath
        ? `対象フォルダ: ${storageState.renameFolderPath} の写真をルールに従って一括で連番リネームします`
        : '選択した Loome 内の写真をルールに従って一括で連番リネームします';
    }
    if (singleSection) singleSection.style.display = 'none';
    if (batchSection) batchSection.style.display = 'block';
    if (submitBtn) submitBtn.textContent = `一括リネーム実行 (${targetIds.length}枚)`;

    const batchCountEl = document.getElementById('storageRenameBatchCount');
    if (batchCountEl) batchCountEl.textContent = String(targetIds.length);

    updateStorageBatchRenamePreview();
    modal.style.display = 'flex';
  }
}
window.openStorageRenameModal = openStorageRenameModal;

function closeStorageRenameModal() {
  const modal = document.getElementById('storageRenameModal');
  if (modal) modal.style.display = 'none';
}
window.closeStorageRenameModal = closeStorageRenameModal;

/**
 * 一括連番リネームモーダルのリアルタイムプレビュー（先頭3〜5件）を更新する
 */
function updateStorageBatchRenamePreview() {
  const previewList = document.getElementById('storageRenamePreviewList');
  const customOptionsBox = document.getElementById('storageRenameCustomOptions');
  if (!previewList) return;

  const selectedRadio = document.querySelector('input[name="storageBatchNamingRule"]:checked');
  const rule = selectedRadio ? selectedRadio.value : 'date_seq';

  if (customOptionsBox) {
    customOptionsBox.style.display = rule === 'custom_seq' ? 'grid' : 'none';
  }

  const prefixInput = document.getElementById('storageRenameCustomPrefix');
  const startNumInput = document.getElementById('storageRenameStartNum');
  const customPrefix = (prefixInput?.value || '').trim() || 'Photo';
  const startNum = Math.max(1, parseInt(startNumInput?.value || '1', 10) || 1);

  const ids = storageState.renamePhotoIds || [];
  const previewCount = Math.min(ids.length, 5);
  previewList.innerHTML = '';

  for (let i = 0; i < previewCount; i++) {
    const id = ids[i];
    const photo = typeof findPhotoByIdAnywhere === 'function'
      ? findPhotoByIdAnywhere(id)
      : (state.photos || []).find(p => p.id === id);
    const oldName = photo?.file_name || photo?.filename || (photo?.file_path ? photo.file_path.split(/[\\/]/).pop() : `photo_${id}.jpg`);
    const { stem, ext } = _splitFilenameExt(oldName);
    const { dateStr, dateTimeStr } = _formatPhotoLocalDateParts(photo);
    const seqStr = String(startNum + i).padStart(3, '0');

    let newName = '';
    if (rule === 'date_seq') {
      newName = `${dateStr}_${seqStr}${ext}`;
    } else if (rule === 'date_original') {
      newName = `${dateTimeStr}_${stem}${ext}`;
    } else {
      newName = `${customPrefix}_${seqStr}${ext}`;
    }

    const row = document.createElement('div');
    row.className = 'storage-rename-preview-row';
    row.innerHTML = `
      <span class="preview-old-name" title="${escapeHtml(oldName)}">${escapeHtml(oldName)}</span>
      <span class="preview-arrow">→</span>
      <span class="preview-new-name" title="${escapeHtml(newName)}">${escapeHtml(newName)}</span>
    `;
    previewList.appendChild(row);
  }

  if (ids.length > previewCount) {
    const more = document.createElement('div');
    more.className = 'storage-rename-preview-more';
    more.textContent = `...他 ${ids.length - previewCount} 枚も同様にリネームされます`;
    previewList.appendChild(more);
  }
}
window.updateStorageBatchRenamePreview = updateStorageBatchRenamePreview;

/**
 * 単一写真のリネームを実行する (POST /api/storage/rename-photo)
 */
async function submitSinglePhotoRename(photoId, newFullName) {
  const trimmed = String(newFullName || '').trim();
  if (!trimmed) {
    if (typeof showToast === 'function') showToast('ファイル名を入力してください', 'info');
    return;
  }

  try {
    const reqBody = {
      photo_id: photoId,
      new_name: trimmed,
    };
    if (storageState.renameLinkId) reqBody.link_id = storageState.renameLinkId;
    if (storageState.renameFolderPath) reqBody.folder_path = storageState.renameFolderPath;
    if (storageState.renameVolumeSerial) reqBody.volume_serial = storageState.renameVolumeSerial;

    const res = await fetch('/api/storage/rename-photo', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(reqBody),
    });
    const data = await res.json();
    if (!res.ok) {
      throw new Error(data.detail || 'ファイル名の変更に失敗しました');
    }

    closeStorageRenameModal();

    // ローカル state.photos およびスタック内の該当写真インスタンスをすべて即時更新
    const instances = typeof findAllPhotoInstancesById === 'function'
      ? findAllPhotoInstancesById(photoId)
      : (state.photos || []).filter(p => p.id === photoId);
    for (const photo of instances) {
      if (data.new_name) {
        photo.file_name = data.new_name;
        photo.filename = data.new_name;
      }
      if (data.new_path) photo.file_path = data.new_path;
      if (data.directory_path) photo.directory_path = data.directory_path;
      if (data.link_id) photo.matched_link_id = data.link_id;
      // インスペクタが古いパスキャッシュを表示しないよう破棄
      delete photo.duplicates;
      delete photo._xmpDetailFetched;
    }

    // グリッド上のカード表示を更新
    const card = document.querySelector(`.photo-card[data-photo-id="${photoId}"], .photo-card[data-id="${photoId}"]`);
    if (card && data.new_name) {
      const nameEl = card.querySelector('.card-filename, .photo-info-name');
      if (nameEl) {
        nameEl.textContent = data.new_name;
        nameEl.title = data.new_name;
      }
    }

    // ファイル名ソート中の場合は並び順を最新化するため再取得
    if (state.sortBy && state.sortBy.includes('file_name') && typeof fetchPhotos === 'function') {
      await fetchPhotos();
    }

    // インスペクタが開いていれば再描画
    if (state.isInspectorOpen && typeof updateInspectorView === 'function') {
      updateInspectorView();
    }

    // ライトボックスが開いていればファイル名表示を更新
    const lbFileNameEl = elements.lightboxFileName || elements.lightboxFilename;
    if (lbFileNameEl && state.currentPhotoIndex >= 0) {
      const lbPhoto = typeof getCurrentLightboxPhoto === 'function'
        ? getCurrentLightboxPhoto()
        : (state.photos || [])[state.currentPhotoIndex];
      if (lbPhoto && lbPhoto.id === photoId && data.new_name) {
        lbFileNameEl.textContent = data.new_name;
        if (elements.exifFileName) elements.exifFileName.textContent = data.new_name;
      }
    }

    if (typeof showToast === 'function') {
      showToast(`ファイル名を「${data.new_name || trimmed}」に変更しました`, 'success', 3500);
    }

    state.activeInspectorPhotoId = photoId;
    const isSingleSelectedTarget = state.selectedPhotoIds && state.selectedPhotoIds.size === 1 && state.selectedPhotoIds.has(photoId);
    if (state.currentPhotoIndex < 0 && state.selectedPhotoIds && state.selectedPhotoIds.size > 0 && !isSingleSelectedTarget && typeof clearSelection === 'function') {
      clearSelection();
    }
    if (state.isInspectorOpen && typeof updateInspectorView === 'function') {
      updateInspectorView();
    }
  } catch (err) {
    console.error('単一写真リネームエラー:', err);
    if (typeof showToast === 'function') {
      showToast(`${err.message || 'ファイル名の変更に失敗しました'}`, 'error', 4000);
    }
  }
}

/**
 * 複数写真の一括連番リネームを実行する (POST /api/storage/batch-rename-photos)
 */
async function submitBatchPhotoRename(photoIds, namingRule, customPrefix, startNumber) {
  const ids = Array.isArray(photoIds) ? photoIds : [];
  if (ids.length === 0) return;

  try {
    const data = await _withStorageProgressPolling(
      t('storage.renaming', '一括リネーム中...'),
      ids.length,
      '',
      async () => {
        const reqBody = {
          photo_ids: ids,
          naming_rule: namingRule || 'date_seq',
          custom_prefix: customPrefix || '',
          start_number: Number(startNumber) || 1,
        };
        if (storageState.renameFolderPath) reqBody.folder_path = storageState.renameFolderPath;
        if (storageState.renameVolumeSerial) reqBody.volume_serial = storageState.renameVolumeSerial;

        const res = await fetch('/api/storage/batch-rename-photos', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(reqBody),
        });
        const json = await res.json();
        if (!res.ok) {
          throw new Error(json.detail || '一括連番リネームに失敗しました');
        }
        return json;
      }
    );

    closeStorageRenameModal();

    const renamedCount = Number(data.renamed_count || 0);
    const skippedCount = Number(data.skipped_count || 0);
    const skipMsg = skippedCount > 0 ? `（スキップ: ${skippedCount}枚）` : '';

    if (typeof showToast === 'function') {
      showToast(`${renamedCount}枚の写真を一括リネームしました${skipMsg}`, 'success', 4000);
    }

    if (typeof clearSelection === 'function' && state.selectedPhotoIds && state.selectedPhotoIds.size > 0) {
      clearSelection();
    }

    if (typeof fetchPhotos === 'function') {
      await fetchPhotos();
    }
    if (state.isInspectorOpen && typeof updateInspectorView === 'function') {
      updateInspectorView();
    }
  } catch (err) {
    console.error('一括リネームエラー:', err);
    if (typeof showToast === 'function') {
      showToast(`${err.message || '一括連番リネームに失敗しました'}`, 'error', 4000);
    }
  }
}

/**
 * リネームモーダルの確定ボタン処理
 */
async function handleStorageRenameSubmit() {
  if (storageState.renameMode === 'single') {
    const photoId = storageState.renamePhotoIds[0];
    const singleInput = document.getElementById('storageRenameSingleInput');
    const stem = (singleInput?.value || '').trim();
    if (!stem) {
      if (typeof showToast === 'function') showToast('ファイル名を入力してください', 'info');
      return;
    }
    const ext = storageState.singlePhotoExt || '';
    const fullName = stem.toLowerCase().endsWith(ext.toLowerCase()) ? stem : `${stem}${ext}`;
    await submitSinglePhotoRename(photoId, fullName);
  } else {
    const selectedRadio = document.querySelector('input[name="storageBatchNamingRule"]:checked');
    const rule = selectedRadio ? selectedRadio.value : 'date_seq';
    const prefixInput = document.getElementById('storageRenameCustomPrefix');
    const startNumInput = document.getElementById('storageRenameStartNum');
    const customPrefix = (prefixInput?.value || '').trim();
    const startNum = Math.max(1, parseInt(startNumInput?.value || '1', 10) || 1);

    if (rule === 'custom_seq' && !customPrefix) {
      if (typeof showToast === 'function') showToast('接頭辞（プレフィックス）を入力してください', 'info');
      prefixInput?.focus();
      return;
    }

    await submitBatchPhotoRename(storageState.renamePhotoIds, rule, customPrefix, startNum);
  }
}

/* ==========================================================================
   イベントリスナー初期化（DOM構築後）
   ========================================================================== */

function initStorageFeatureEvents() {
  // 初回に storage ルート・フォルダ一覧を取得しておく（ロック中は refreshAll 側でロック解除後に取得）
  const lockOverlay = document.getElementById('securityLockOverlay');
  if (!lockOverlay || !lockOverlay.style.display || lockOverlay.style.display === 'none') {
    fetchStorageFolders();
  }

  // --- 1. 写真カードのドラッグ開始・終了（グリッドイベント委譲） ---
  const photoGrid = document.getElementById('photoGrid');
  if (photoGrid) {
    photoGrid.addEventListener('dragstart', (e) => {
      const card = e.target.closest('.photo-card');
      if (!card) return;
      const photoId = parseInt(card.dataset.photoId || card.dataset.id, 10);
      if (!photoId) return;

      // ドラッグ開始したカードが選択済みなら選択中の全写真ID、未選択ならその1枚のみ
      const dragIds = (state.selectedPhotoIds && state.selectedPhotoIds.has(photoId))
        ? Array.from(state.selectedPhotoIds)
        : [photoId];

      window._draggingPhotoIds = dragIds;
      card.classList.add('is-dragging-card');

      if (e.dataTransfer) {
        e.dataTransfer.effectAllowed = 'copyMove';
        e.dataTransfer.setData('text/plain', JSON.stringify(dragIds));
        e.dataTransfer.setData('application/x-photomanager-photos', JSON.stringify(dragIds));
      }
    });

    photoGrid.addEventListener('dragend', (e) => {
      window._draggingPhotoIds = [];
      document.querySelectorAll('.photo-card.is-dragging-card').forEach(el => {
        el.classList.remove('is-dragging-card');
      });
      document.querySelectorAll('.folder-tree-item.drag-over-storage').forEach(el => {
        el.classList.remove('drag-over-storage');
      });
    });
  }

  // --- 2. 右クリックメニュー内の Loome コピー / 移動（小窓ピッカー起動） / リネーム ---
  const ctxStorageImportItem = document.getElementById('contextMenuStorageImportItem');
  if (ctxStorageImportItem) {
    ctxStorageImportItem.addEventListener('click', (e) => {
      e.stopPropagation();
      if (typeof window.openLoomePickerModal === 'function') {
        window.openLoomePickerModal({ mode: 'import' });
      }
    });
  }

  const ctxStorageMoveItem = document.getElementById('contextMenuStorageMoveItem');
  if (ctxStorageMoveItem) {
    ctxStorageMoveItem.addEventListener('click', (e) => {
      e.stopPropagation();
      if (typeof window.openLoomePickerModal === 'function') {
        window.openLoomePickerModal({ mode: 'move' });
      }
    });
  }

  const ctxStorageRenameItem = document.getElementById('contextMenuStorageRenameItem');
  if (ctxStorageRenameItem) {
    ctxStorageRenameItem.addEventListener('click', (e) => {
      e.stopPropagation();
      const { storagePhotoIds } = getSelectedPhotosStorageBreakdown();
      openStorageRenameModal(storagePhotoIds);
    });
  }

  // --- 4. フォルダ右クリックメニュー (#folderMenuStorageGroup / 外部フォルダ取り込み) ---
  const folderImportExtFolderBtn = document.getElementById('folderMenuStorageImportFolder');
  if (folderImportExtFolderBtn) {
    folderImportExtFolderBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const target = state.contextFolderTarget;
      if (typeof closeFolderContextMenu === 'function') closeFolderContextMenu();
      if (!target || typeof window.importExternalFolderToLoome !== 'function') return;
      window.importExternalFolderToLoome(null, target.path, target.name);
    });
  }

  const folderImportFilesBtn = document.getElementById('folderMenuStorageImportFiles');
  if (folderImportFilesBtn) {
    folderImportFilesBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const target = state.contextFolderTarget;
      if (typeof closeFolderContextMenu === 'function') closeFolderContextMenu();
      if (!target) return;
      window._pendingUploadDest = { path: target.path, name: target.name };
      document.getElementById('fileUploadInput')?.click();
    });
  }

  const folderCopyToLoomeBtn = document.getElementById('folderMenuCopyFolderToLoome');
  if (folderCopyToLoomeBtn) {
    folderCopyToLoomeBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const target = state.contextFolderTarget;
      if (typeof closeFolderContextMenu === 'function') closeFolderContextMenu();
      if (!target || typeof window.openLoomePickerModal !== 'function') return;
      window.openLoomePickerModal({
        mode: 'import_folder',
        sourceDir: target.path,
        sourceName: target.name,
      });
    });
  }

  const folderCreateSubBtn = document.getElementById('folderMenuStorageCreateSub');
  if (folderCreateSubBtn) {
    folderCreateSubBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const target = state.contextFolderTarget;
      if (!target) return;
      openStorageFolderModal('create', target.path, target.name);
    });
  }

  const folderRenameBtn = document.getElementById('folderMenuStorageRename');
  if (folderRenameBtn) {
    folderRenameBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const target = state.contextFolderTarget;
      if (!target || target.isStorageRoot) return;
      openStorageFolderModal('rename', target.path, target.name);
    });
  }

  const folderExportBtn = document.getElementById('folderMenuStorageExport');
  if (folderExportBtn) {
    folderExportBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const target = state.contextFolderTarget;
      if (!target) return;
      exportStorageFolderToExternal(target.path, target.name);
    });
  }

  const folderDeleteBtn = document.getElementById('folderMenuStorageDelete');
  if (folderDeleteBtn) {
    folderDeleteBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const target = state.contextFolderTarget;
      if (!target || target.isStorageRoot) return;
      deleteEmptyStorageFolder(target.path, target.name);
    });
  }

  const folderCreateLoomeBtn = document.getElementById('folderMenuCreateLoome');
  if (folderCreateLoomeBtn) {
    folderCreateLoomeBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const target = state.contextFolderTarget;
      if (!target || !target.volumeSerial) return;
      createLoomeOnVolume(target.volumeSerial, target.driveLetter || target.path, target.name);
    });
  }

  const folderRemoveLoomeBtn = document.getElementById('folderMenuRemoveLoome');
  if (folderRemoveLoomeBtn) {
    folderRemoveLoomeBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const target = state.contextFolderTarget;
      if (!target || !target.volumeSerial) return;
      removeLoomeFromVolume(target.volumeSerial, target.name);
    });
  }

  // --- 5. サブフォルダ作成・名前変更モーダル (#storageFolderModal) ---
  const closeFolderModalBtn = document.getElementById('closeStorageFolderModalBtn');
  const cancelFolderModalBtn = document.getElementById('cancelStorageFolderModalBtn');
  const submitFolderModalBtn = document.getElementById('storageFolderSubmitBtn');
  const folderNameInput = document.getElementById('storageFolderNameInput');
  const storageFolderModal = document.getElementById('storageFolderModal');

  if (closeFolderModalBtn) closeFolderModalBtn.addEventListener('click', closeStorageFolderModal);
  if (cancelFolderModalBtn) cancelFolderModalBtn.addEventListener('click', closeStorageFolderModal);
  if (storageFolderModal) {
    storageFolderModal.addEventListener('click', (e) => {
      if (e.target === storageFolderModal) closeStorageFolderModal();
    });
  }
  const handleFolderModalSubmit = () => {
    const val = (folderNameInput?.value || '').trim();
    if (storageState.folderModalMode === 'create') {
      submitCreateStorageSubfolder(storageState.folderModalTargetPath, val);
    } else {
      submitRenameStorageFolder(storageState.folderModalTargetPath, val);
    }
  };
  if (submitFolderModalBtn) submitFolderModalBtn.addEventListener('click', handleFolderModalSubmit);
  if (folderNameInput) {
    folderNameInput.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Enter') {
        e.preventDefault();
        handleFolderModalSubmit();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        closeStorageFolderModal();
      }
    });
  }

  // --- 6. 写真リネームモーダル (#storageRenameModal) ---
  const closeRenameModalBtn = document.getElementById('closeStorageRenameModalBtn');
  const cancelRenameModalBtn = document.getElementById('cancelStorageRenameModalBtn');
  const submitRenameModalBtn = document.getElementById('storageRenameSubmitBtn');
  const singleRenameInput = document.getElementById('storageRenameSingleInput');
  const storageRenameModal = document.getElementById('storageRenameModal');

  if (closeRenameModalBtn) closeRenameModalBtn.addEventListener('click', closeStorageRenameModal);
  if (cancelRenameModalBtn) cancelRenameModalBtn.addEventListener('click', closeStorageRenameModal);
  if (storageRenameModal) {
    storageRenameModal.addEventListener('click', (e) => {
      if (e.target === storageRenameModal) closeStorageRenameModal();
    });
  }
  if (submitRenameModalBtn) {
    submitRenameModalBtn.addEventListener('click', handleStorageRenameSubmit);
  }
  if (singleRenameInput) {
    singleRenameInput.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Enter') {
        e.preventDefault();
        handleStorageRenameSubmit();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        closeStorageRenameModal();
      }
    });
  }

  document.querySelectorAll('input[name="storageBatchNamingRule"]').forEach(radio => {
    radio.addEventListener('change', updateStorageBatchRenamePreview);
  });
  const prefixInput = document.getElementById('storageRenameCustomPrefix');
  const startNumInput = document.getElementById('storageRenameStartNum');
  if (prefixInput) {
    prefixInput.addEventListener('input', updateStorageBatchRenamePreview);
    prefixInput.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Enter') {
        e.preventDefault();
        handleStorageRenameSubmit();
      }
    });
  }
  if (startNumInput) {
    startNumInput.addEventListener('input', updateStorageBatchRenamePreview);
    startNumInput.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Enter') {
        e.preventDefault();
        handleStorageRenameSubmit();
      }
    });
  }

  // --- 7. F2 キーボードショートカット ---
  window.addEventListener('keydown', (e) => {
    if (e.key !== 'F2') return;
    const tag = e.target && e.target.tagName ? e.target.tagName.toUpperCase() : '';
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || e.target?.isContentEditable) {
      return;
    }
    // すでにリネームモーダルやフォルダモーダルが開いている場合は無視
    if (storageRenameModal && storageRenameModal.style.display !== 'none') return;
    if (storageFolderModal && storageFolderModal.style.display !== 'none') return;

    const targetIds = getTargetStoragePhotoIdsForRename();
    if (targetIds.length > 0) {
      e.preventDefault();
      openStorageRenameModal(targetIds);
    }
  });
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', initStorageFeatureEvents);
} else {
  initStorageFeatureEvents();
}
