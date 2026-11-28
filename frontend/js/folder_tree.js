/**
 * フォルダツリー（左ペイン「📁 フォルダ」タブ）
 * ショートカット → 接続中ドライブ → 区切り線 → 未接続ボリューム（キャッシュのみ）の順に、
 * 遅延展開ツリーとして表示する。データは /api/folder-tree/roots と /api/folder-tree/children から取得する。
 */

const folderTreeState = {
  roots: null,                 // /api/folder-tree/roots の取得結果
  childrenData: new Map(),     // ノードキー → 子フォルダ取得結果（取得済み）
  childrenPromises: new Map(), // ノードキー → 取得中の Promise（重複リクエスト防止）
  expanded: new Map(),         // 展開中のノードキー → ノード情報（再取得時のパラメータに使う）
  renderToken: 0,              // 古い取得結果で描画し直さないための世代番号
  showOfflineVolumes: localStorage.getItem('pm_show_offline_volumes') !== 'false',
};

const FOLDER_SVG_CLOSED = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>';
const FOLDER_SVG_OPEN = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/><line x1="2" y1="10" x2="22" y2="10"/></svg>';
const DRIVE_SVG_DEFAULT = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><line x1="22" y1="12" x2="2" y2="12"/><path d="M5.45 5.11L2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z"/><line x1="6" y1="16" x2="6.01" y2="16"/><line x1="10" y1="16" x2="10.01" y2="16"/></svg>';

const FOLDER_TREE_SHORTCUT_ICONS = {
  storage: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z"/><polyline points="3.27 6.96 12 12.01 20.73 6.96"/><line x1="12" y1="22.08" x2="12" y2="12"/></svg>',
  pictures: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="2" ry="2"/><circle cx="8.5" cy="8.5" r="1.5"/><polyline points="21 15 16 10 5 21"/></svg>',
  documents: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>',
  desktop: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="3" width="20" height="14" rx="2" ry="2"/><line x1="8" y1="21" x2="16" y2="21"/><line x1="12" y1="17" x2="12" y2="21"/></svg>',
};
const FOLDER_TREE_DRIVE_ICONS = {
  fixed: DRIVE_SVG_DEFAULT,
  removable: DRIVE_SVG_DEFAULT,
  network: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><line x1="2" y1="12" x2="22" y2="12"/><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/></svg>',
  cdrom: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><circle cx="12" cy="12" r="3"/></svg>',
  ramdisk: DRIVE_SVG_DEFAULT,
};

/** 比較用のパス正規化（区切りを \ に統一・末尾区切り除去・小文字化） */
function _ftNormPath(path) {
  return String(path || '').replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
}

/** ノードキー（表示グループ＋正規化パス）。同じパスでもショートカット配下とドライブ配下は別々に開閉する */
function _ftKey(scope, path) {
  return `${scope}|${_ftNormPath(path)}`;
}

function _ftFormatCount(n) {
  return Number(n || 0).toLocaleString('ja-JP');
}

/* --------------------------------------------------------------------------
   ノード情報の生成
   -------------------------------------------------------------------------- */
function _ftShortcutNode(s) {
  const isStorage = !!s.is_storage || s.key === 'storage' || String(s.key || '').startsWith('loome_');
  const isStorageRoot = !!s.is_storage_root || isStorage;
  const isPrimaryLoome = s.is_primary_loome !== undefined ? !!s.is_primary_loome : (s.key === 'storage');
  return {
    kind: 'shortcut', scope: 'sc', key: _ftKey('sc', s.path), name: s.name, path: s.path,
    icon: FOLDER_TREE_SHORTCUT_ICONS[s.key] || (isStorage ? FOLDER_TREE_SHORTCUT_ICONS.storage : FOLDER_SVG_CLOSED), status: isStorage ? 'managed' : 'root', count: 0, total: s.total,
    hasManaged: !!s.has_managed || isStorage, hasChildren: true, isMissing: false, isOffline: false,
    volumeSerial: s.volume_serial || null, serialMode: s.volume_serial ? 'match_or_null' : 'any', isStorage, isStorageRoot, isPrimaryLoome,
  };
}

function _ftDriveNode(d) {
  return {
    kind: 'drive', scope: 'on', key: _ftKey('on', d.path), name: d.name, path: d.path,
    icon: FOLDER_TREE_DRIVE_ICONS[d.drive_type] || DRIVE_SVG_DEFAULT, status: 'root', count: 0, total: d.total,
    hasManaged: !!d.has_managed, hasChildren: true, isMissing: false, isOffline: false,
    volumeSerial: d.volume_serial || null, serialMode: d.serial_mode || 'any', driveType: d.drive_type, label: d.label || '', customName: d.custom_name || '', shortSerial: d.short_serial || '', letter: d.letter || '', loomeEnabled: !!d.loome_enabled, foreignLoome: !!d.foreign_loome, foreignLoomeInfo: d.foreign_loome_info || null, hasChildren: !d.foreign_loome,
  };
}

function _ftOfflineNode(v) {
  const scope = `off:${v.key}`;
  return {
    kind: 'offline', scope, key: _ftKey(scope, v.path), name: v.name, path: v.path,
    icon: DRIVE_SVG_DEFAULT, status: 'root', count: 0, total: v.total, hasManaged: true, hasChildren: true,
    isMissing: false, isOffline: true, volumeSerial: v.volume_serial || null,
    serialMode: v.serial_mode || 'any', letter: v.letter || '', label: v.label || '', customName: v.custom_name || '', shortSerial: v.short_serial || '',
  };
}

function _ftChildNode(parent, c) {
  const isStorage = !!c.is_storage || !!parent?.isStorage;
  const isStorageRoot = !!c.is_storage_root;
  const directCount = Number(c.count || 0);
  const totalCount = Number(c.total || 0);
  const subCount = c.sub_count !== undefined
    ? Number(c.sub_count || 0)
    : Math.max(0, totalCount - directCount);
  return {
    kind: 'folder', scope: parent.scope, key: _ftKey(parent.scope, c.path), name: c.name, path: c.path,
    icon: FOLDER_SVG_CLOSED, status: c.status, count: directCount, subCount, total: totalCount, hasManaged: !!c.has_managed || isStorage,
    hasChildren: !!c.has_children, isMissing: !!c.is_missing, isOffline: parent.isOffline,
    volumeSerial: parent.volumeSerial, serialMode: parent.serialMode, isStorage, isStorageRoot, isPrimaryLoome: !!parent.isPrimaryLoome, label: parent.label || '', customName: parent.customName || '', shortSerial: parent.shortSerial || '', letter: parent.letter || '',
  };
}

function _ftRootNodes() {
  const roots = folderTreeState.roots || {};
  return [
    ...(roots.shortcuts || []).map(_ftShortcutNode),
    ...(roots.drives || []).map(_ftDriveNode),
    ...(roots.offline_volumes || []).map(_ftOfflineNode),
  ];
}

/* --------------------------------------------------------------------------
   データ取得
   -------------------------------------------------------------------------- */
async function _ftFetchChildren(node) {
  if (folderTreeState.childrenData.has(node.key)) return folderTreeState.childrenData.get(node.key);
  if (folderTreeState.childrenPromises.has(node.key)) return folderTreeState.childrenPromises.get(node.key);

  const params = new URLSearchParams({ path: node.path, serial_mode: node.serialMode || 'any' });
  if (node.volumeSerial) params.append('volume_serial', node.volumeSerial);
  if (node.isOffline) params.append('offline', 'true');

  const promise = fetch(`/api/folder-tree/children?${params.toString()}`)
    .then(async (res) => {
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      folderTreeState.childrenData.set(node.key, data);
      return data;
    })
    .finally(() => {
      folderTreeState.childrenPromises.delete(node.key);
    });
  folderTreeState.childrenPromises.set(node.key, promise);
  return promise;
}

/** 現在のルート一覧に属さない展開状態（外したドライブ等）を破棄する */
function _ftPruneExpanded() {
  const rootKeys = _ftRootNodes().map(r => r.key);
  for (const key of Array.from(folderTreeState.expanded.keys())) {
    const alive = rootKeys.some(rk => key === rk || key.startsWith(rk + '\\'));
    if (!alive) folderTreeState.expanded.delete(key);
  }
}

/**
 * ツリー全体を再取得して描画する（スキャン・管理状態変更・ドライブ抜き差し後に呼ぶ）。
 * 展開中のノードは子を先に読み込んでから描画し、ちらつきを防ぐ。
 */
async function refreshFolderTree(forceRefresh = false) {
  const token = ++folderTreeState.renderToken;
  try {
    const url = forceRefresh ? '/api/folder-tree/roots?refresh=1' : '/api/folder-tree/roots';
    const res = await fetch(url);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const roots = await res.json();
    if (token !== folderTreeState.renderToken) return;

    folderTreeState.roots = roots;
    folderTreeState.childrenData.clear();
    folderTreeState.childrenPromises.clear();
    _ftPruneExpanded();

    await Promise.all(
      Array.from(folderTreeState.expanded.values()).map(n => _ftFetchChildren(n).catch((err) => {
        console.warn('フォルダツリー: 子フォルダの先読みに失敗しました', n.path, err);
        return null;
      }))
    );
    if (token !== folderTreeState.renderToken) return;
    renderFolderTree();
  } catch (err) {
    console.error('フォルダツリー取得エラー:', err);
    if (token === folderTreeState.renderToken && elements.folderList) {
      elements.folderList.replaceChildren(_ftHintLi('フォルダツリーの取得に失敗しました'));
    }
  }
}

/* --------------------------------------------------------------------------
   描画
   -------------------------------------------------------------------------- */
function _ftHintLi(text) {
  const li = document.createElement('li');
  li.className = 'empty-hint folder-tree-hint';
  li.textContent = text;
  return li;
}

function _ftSectionLi(text) {
  const li = document.createElement('li');
  li.className = 'folder-tree-section';
  li.textContent = text;
  return li;
}

function _ftSeparatorLi() {
  const li = document.createElement('li');
  li.className = 'folder-tree-separator';
  li.setAttribute('role', 'separator');
  return li;
}

/** 取得済みデータを使ってツリー全体を描画する（未取得の展開ノードは読み込み中表示の後に追従描画） */
function renderFolderTree() {
  const container = elements.folderList;
  if (!container || !folderTreeState.roots) return;

  const roots = folderTreeState.roots;
  const shortcuts = roots.shortcuts || [];
  const drives = roots.drives || [];
  const offline = roots.offline_volumes || [];

  const offlineToggleBtn = document.getElementById('toggleOfflineVolumesBtn');
  if (offlineToggleBtn) {
    const showOff = Boolean(folderTreeState.showOfflineVolumes);
    offlineToggleBtn.classList.toggle('active', showOff);
    offlineToggleBtn.setAttribute('aria-pressed', showOff ? 'true' : 'false');
    offlineToggleBtn.textContent = offline.length > 0 ? `未接続(${offline.length})` : '未接続';
    offlineToggleBtn.title = showOff
      ? `未接続メディア（${offline.length}件）を表示中（クリックで非表示）`
      : `未接続メディア（${offline.length}件）を非表示中（クリックで表示）`;
  }

  const frag = document.createDocumentFragment();
  if (shortcuts.length > 0) {
    frag.appendChild(_ftSectionLi('ショートカット'));
    shortcuts.forEach(s => frag.appendChild(_ftBuildNodeLi(_ftShortcutNode(s))));
  }
  frag.appendChild(_ftSectionLi('ドライブ・登録メディア'));
  if (drives.length > 0) {
    drives.forEach(d => frag.appendChild(_ftBuildNodeLi(_ftDriveNode(d))));
  } else {
    frag.appendChild(_ftHintLi('接続中のドライブがありません'));
  }
  if (offline.length > 0 && folderTreeState.showOfflineVolumes) {
    frag.appendChild(_ftSeparatorLi());
    frag.appendChild(_ftSectionLi('未接続（キャッシュのみ）'));
    offline.forEach(v => frag.appendChild(_ftBuildNodeLi(_ftOfflineNode(v))));
  }
  container.replaceChildren(frag);
  syncFolderTreeFilterStates();
  if (_activeScanningPath) {
    const reItem = _ftFindItemByPath(_activeScanningPath);
    if (reItem) {
      reItem.classList.add('is-scanning-target');
    }
  }
}

function _ftIcon(node, isExpanded) {
  if (node.kind === 'folder') return isExpanded ? FOLDER_SVG_OPEN : FOLDER_SVG_CLOSED;
  return node.icon || FOLDER_SVG_CLOSED;
}

function _ftTooltip(node) {
  const lines = [node.path];
  if (node.volumeSerial) {
    const mediaDesc = [node.customName ? `識別名: ${node.customName}` : '', node.label ? `ラベル: ${node.label}` : '', `VSN: ${node.shortSerial || node.volumeSerial}`].filter(Boolean).join(' / ');
    lines.push(`メディア [${mediaDesc}]`);
  }
  if (node.kind === 'offline') {
    lines.push(`未接続のドライブです（前回 ${node.letter}${node.label ? ` / ${node.label}` : ''}）`);
    lines.push('保存済みのサムネイルで閲覧・絞り込みができます');
  } else if (node.isOffline) {
    lines.push('未接続のドライブ上のフォルダです（キャッシュのみ）');
  } else if (node.isMissing) {
    lines.push('ライブラリに写真がありますが、実フォルダが見つかりません');
  } else if (node.status === 'managed') {
    lines.push('管理中のフォルダ');
  } else if (node.status === 'ignored') {
    lines.push('管理対象外（除外）');
  } else if (node.status === 'unmanaged') {
    lines.push('未登録のフォルダ（右クリックで管理に追加）');
  }
  if (node.total > 0) {
    if (node.kind === 'folder') {
      const directCnt = Number(node.count || 0);
      const subCnt = node.subCount !== undefined
        ? Number(node.subCount || 0)
        : Math.max(0, Number(node.total || 0) - directCnt);
      lines.push(`写真: 合計 ${_ftFormatCount(node.total)} 枚（直下: ${_ftFormatCount(directCnt)} 枚 / 子フォルダ: ${_ftFormatCount(subCnt)} 枚）`);
    } else {
      lines.push(`写真: 配下 ${_ftFormatCount(node.total)} 枚`);
    }
  } else if (node.hasManaged) {
    lines.push('● 配下に管理フォルダがあります');
  }
  return lines.join('\n');
}

function _ftBadges(node) {
  if (node.foreignLoome) {
    const b = document.createElement('span');
    b.className = 'badge-folder-missing';
    b.style.cssText = 'background:rgba(239,68,68,0.16); color:#f87171; border:1px solid rgba(239,68,68,0.4); font-size:10px; padding:1px 5px; border-radius:4px;';
    b.textContent = '🔒 他人のLoome';
    b.title = '他者のLoomeが検出されたため、エシカル保護により閲覧・管理登録をブロックしています';
    return [b];
  }
  const badges = [];
  if (node.status === 'ignored') {
    const b = document.createElement('span');
    b.className = 'badge-folder-status ignored';
    b.textContent = '除外';
    badges.push(b);
  }
  if (node.isMissing) {
    const b = document.createElement('span');
    b.className = 'badge-folder-missing';
    b.textContent = '消失';
    badges.push(b);
  }
  if (node.total > 0) {
    const b = document.createElement('span');
    b.className = 'nav-count';
    b.textContent = _ftFormatCount(node.total);
    if (node.kind === 'folder') {
      const directCnt = Number(node.count || 0);
      const subCnt = node.subCount !== undefined
        ? Number(node.subCount || 0)
        : Math.max(0, Number(node.total || 0) - directCnt);
      b.title = `合計 ${_ftFormatCount(node.total)} 枚（直下: ${_ftFormatCount(directCnt)} 枚 / 子フォルダ: ${_ftFormatCount(subCnt)} 枚）`;
    } else {
      b.title = `配下合計 ${_ftFormatCount(node.total)} 枚`;
    }
    badges.push(b);
  } else if (node.hasManaged) {
    const b = document.createElement('span');
    b.className = 'folder-managed-dot';
    b.textContent = '●';
    badges.push(b);
  }
  if ((node.kind === 'drive' || node.kind === 'offline') && node.volumeSerial && (node.total > 0 || node.hasManaged)) {
    const editBtn = document.createElement('button');
    editBtn.type = 'button';
    editBtn.className = 'folder-inline-unmanage-btn drive-rename-btn';
    editBtn.textContent = '✎';
    editBtn.title = 'メディアの識別名（ニックネーム）・ラベルを設定';
    editBtn.style.cssText = 'background:transparent; border:none; color:var(--text-muted); cursor:pointer; font-size:11px; padding:1px 4px; margin-left:2px; border-radius:3px; line-height:1; opacity:0.75; flex-shrink:0; transition:color 0.15s, background 0.15s, opacity 0.15s;';
    editBtn.addEventListener('mouseenter', () => {
      editBtn.style.color = 'var(--accent-primary, #e14d2a)';
      editBtn.style.background = 'rgba(var(--accent-rgb, 225, 77, 42), 0.14)';
      editBtn.style.opacity = '1';
    });
    editBtn.addEventListener('mouseleave', () => {
      editBtn.style.color = 'var(--text-muted)';
      editBtn.style.background = 'transparent';
      editBtn.style.opacity = '0.75';
    });
    editBtn.addEventListener('click', async (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (typeof window.promptRenameVolume === 'function') {
        await window.promptRenameVolume(node.volumeSerial, node.customName || '', node.label || '', node.letter || '');
      }
    });
    badges.push(editBtn);
  }
  if (node.kind === 'offline') {
    const rmBtn = document.createElement('button');
    rmBtn.type = 'button';
    rmBtn.className = 'folder-inline-unmanage-btn';
    rmBtn.textContent = '✕';
    rmBtn.title = 'この未接続メディアを管理から外す（登録削除）';
    rmBtn.style.cssText = 'background:transparent; border:none; color:var(--text-muted); cursor:pointer; font-size:11px; padding:1px 4px; margin-left:2px; border-radius:3px; line-height:1; opacity:0.8; flex-shrink:0; transition:color 0.15s, background 0.15s, opacity 0.15s;';
    rmBtn.addEventListener('mouseenter', () => {
      rmBtn.style.color = 'var(--danger, #ef4444)';
      rmBtn.style.background = 'rgba(239, 68, 68, 0.14)';
      rmBtn.style.opacity = '1';
    });
    rmBtn.addEventListener('mouseleave', () => {
      rmBtn.style.color = 'var(--text-muted)';
      rmBtn.style.background = 'transparent';
      rmBtn.style.opacity = '0.8';
    });
    rmBtn.addEventListener('click', async (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (node.volumeSerial && typeof window.promptAndRemoveManagedVolume === 'function') {
        const displayHint = node.customName || node.label || node.name || '';
        await window.promptAndRemoveManagedVolume(node.volumeSerial, displayHint, Number(node.total || 0));
      } else {
        openFolderContextMenu(e.clientX, e.clientY, {
          name: node.name,
          fullPath: node.path,
          status: node.status,
          kind: node.kind,
          isMissing: !!node.isMissing,
          isOffline: !!node.isOffline,
          count: Number(node.count || 0),
          subCount: Number(node.subCount || 0),
          totalCount: Number(node.total || 0),
          hasManaged: node.hasManaged,
          hasChildren: !!node.hasChildren,
          volumeSerial: node.volumeSerial || null,
          serialMode: node.serialMode || 'any',
        });
      }
    });
    badges.push(rmBtn);
  } else if (node.isMissing && (node.total > 0 || node.hasManaged)) {
    const rmBtn = document.createElement('button');
    rmBtn.type = 'button';
    rmBtn.className = 'folder-inline-unmanage-btn';
    rmBtn.textContent = '✕';
    rmBtn.title = 'この消失フォルダを管理から外す（リンク削除）';
    rmBtn.style.cssText = 'background:transparent; border:none; color:var(--text-muted); cursor:pointer; font-size:11px; padding:1px 4px; margin-left:2px; border-radius:3px; line-height:1; opacity:0.8; flex-shrink:0; transition:color 0.15s, background 0.15s, opacity 0.15s;';
    rmBtn.addEventListener('mouseenter', () => {
      rmBtn.style.color = 'var(--danger, #ef4444)';
      rmBtn.style.background = 'rgba(239, 68, 68, 0.14)';
      rmBtn.style.opacity = '1';
    });
    rmBtn.addEventListener('mouseleave', () => {
      rmBtn.style.color = 'var(--text-muted)';
      rmBtn.style.background = 'transparent';
      rmBtn.style.opacity = '0.8';
    });
    rmBtn.addEventListener('click', async (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (typeof window.promptAndCleanupMissingFolder === 'function') {
        await window.promptAndCleanupMissingFolder(node.path, node.name, node.volumeSerial || null);
      }
    });
    badges.push(rmBtn);
  }
  return badges;
}

function _ftFilterState(node) {
  if (!state.currentFilter) return null;
  const fSerial = state.currentFilter.volumeSerial || '';
  if (!state.currentFilter.value && fSerial && (state.currentFilter.type === 'folder' || state.currentFilter.type === 'folder_exclude')) {
    if ((node.kind === 'drive' || node.kind === 'offline') && node.volumeSerial === fSerial) {
      return state.currentFilter.type === 'folder' ? 'include' : 'exclude';
    }
    return null;
  }
  if (!state.currentFilter.value) return null;
  if (_ftNormPath(state.currentFilter.value) !== _ftNormPath(node.path)) return null;
  if (fSerial && node.volumeSerial && fSerial !== node.volumeSerial) return null;
  if (state.currentFilter.type === 'folder') return 'include';
  if (state.currentFilter.type === 'folder_exclude') return 'exclude';
  return null;
}

/**
 * フォルダツリー内のすべての .folder-tree-item に対して、
 * 自身の選択状態（active / active-exclude）および配下サブフォルダの選択状態（has-active-child-* ＆ 道しるべバッジ）を同期する
 */
function syncFolderTreeFilterStates() {
  const isFolderFilter = state.currentFilter &&
    (state.currentFilter.type === 'folder' || state.currentFilter.type === 'folder_exclude') &&
    Boolean(state.currentFilter.value);
  const targetNorm = isFolderFilter ? _ftNormPath(state.currentFilter.value) : '';
  const isExclude = isFolderFilter && state.currentFilter.type === 'folder_exclude';
  const filterSerial = (state.currentFilter && state.currentFilter.volumeSerial) || '';
  const isMediaRootFilter = Boolean(state.currentFilter && (state.currentFilter.type === 'folder' || state.currentFilter.type === 'folder_exclude') && !state.currentFilter.value && filterSerial);

  // Loome（内部ストレージ）配下のパスかどうかを判定（ドキュメント配下にアプリ本体が置かれていても「ドキュメント」や「C:」が誤って+1点灯しないようにする）
  const storageRootsNorm = ((folderTreeState.roots && folderTreeState.roots.shortcuts) || [])
    .filter(s => s && (s.is_storage || s.key === 'storage' || String(s.key || '').startsWith('loome_')))
    .map(s => _ftNormPath(s.path))
    .filter(Boolean);
  const isTargetInStorage = Boolean(
    isFolderFilter &&
    targetNorm &&
    storageRootsNorm.some(sr => targetNorm === sr || targetNorm.startsWith(sr + '\\'))
  );

  document.querySelectorAll('#folderList .folder-tree-item').forEach(el => {
    const itemPath = _ftNormPath(el.dataset.filterValue || '');
    const itemSerial = el.dataset.volumeSerial || '';
    const itemKind = el.dataset.nodeKind || '';
    const itemIsStorage = el.classList.contains('is-storage-folder');
    const serialMatches = !filterSerial || !itemSerial || itemSerial === filterSerial;
    const isExact = (isMediaRootFilter && (itemKind === 'drive' || itemKind === 'offline') && itemSerial === filterSerial) || (isFolderFilter && itemPath && itemPath === targetNorm && serialMatches);
    const isAncestor = isFolderFilter && itemPath && !isExact && targetNorm.startsWith(itemPath + '\\') && serialMatches && (!isTargetInStorage || itemIsStorage);

    el.classList.toggle('active', isExact && !isExclude);
    el.classList.toggle('active-exclude', isExact && isExclude);
    el.classList.toggle('has-active-child-include', isAncestor && !isExclude);
    el.classList.toggle('has-active-child-exclude', isAncestor && isExclude);

    el.querySelectorAll('.folder-filter-state-badge').forEach(b => b.remove());
    if (isExact) {
      const stateBadge = document.createElement('span');
      stateBadge.className = `folder-filter-state-badge child-filter-badge ${isExclude ? 'is-exclude' : 'is-include'}`;
      stateBadge.textContent = isExclude ? '−' : '+';
      stateBadge.title = isExclude ? 'このフォルダを除外中（もう1回クリックで解除）' : 'このフォルダで絞り込み中（もう1回クリックで除外へ切替）';
      const nameEl = el.querySelector('.folder-tree-name');
      if (nameEl) el.insertBefore(stateBadge, nameEl);
    }

    el.querySelectorAll('.child-filter-badge:not(.folder-filter-state-badge)').forEach(b => b.remove());
    if (isAncestor) {
      const badge = document.createElement('span');
      badge.className = `child-filter-badge ${isExclude ? 'is-exclude' : 'is-include'}`;
      badge.textContent = isExclude ? '−1' : '+1';
      badge.title = isExclude
        ? `配下のサブフォルダ（${state.currentFilter.value}）を除外中`
        : `配下のサブフォルダ（${state.currentFilter.value}）で絞り込み中`;
      const countEl = el.querySelector('.nav-count, .folder-managed-dot');
      if (countEl) el.insertBefore(badge, countEl);
      else el.appendChild(badge);
    }
  });
}
window.syncFolderTreeFilterStates = syncFolderTreeFilterStates;

function _ftBuildNodeLi(node) {
  const li = document.createElement('li');
  li.className = 'folder-tree-node';

  const isExpanded = node.hasChildren && folderTreeState.expanded.has(node.key);
  const item = document.createElement('div');
  const classes = ['folder-tree-item', `status-${node.status}`, `kind-${node.kind}`];
  if (node.hasManaged) classes.push('has-managed');
  if (node.isMissing) classes.push('is-missing');
  if (node.isOffline) classes.push('is-offline');
  if (node.isStorage) classes.push('is-storage-folder');
  if (node.isStorageRoot) classes.push('is-storage-root');
  const filterState = _ftFilterState(node);
  if (filterState === 'include') classes.push('active');
  else if (filterState === 'exclude') classes.push('active-exclude');
  item.className = classes.join(' ');
  // setFilter() のアクティブ表示更新と互換を保つための属性
  item._ftNode = node;
  item.dataset.filterType = 'folder';
  item.dataset.filterValue = node.path;
  item.dataset.status = node.status;
  item.dataset.volumeSerial = node.volumeSerial || '';
  item.dataset.serialMode = node.serialMode || 'any';
  item.dataset.nodeKind = node.kind || 'folder';
  if (node.isStorage) {
    item.dataset.storagePath = node.path;
  }

  const toggle = document.createElement('span');
  if (node.hasChildren) {
    toggle.className = `folder-toggle-btn ${isExpanded ? '' : 'collapsed'}`.trim();
    toggle.textContent = isExpanded ? '▼' : '▶';
    toggle.title = isExpanded ? '折りたたむ' : '展開';
  } else {
    toggle.className = 'folder-toggle-spacer';
  }

  const icon = document.createElement('span');
  icon.className = 'folder-tree-icon';
  icon.innerHTML = _ftIcon(node, isExpanded);

  const name = document.createElement('span');
  name.className = 'folder-tree-name';
  if (node.kind === 'drive' && (node.total > 0 || node.hasManaged)) {
    const dot = document.createElement('span');
    dot.className = 'drive-online-dot';
    dot.textContent = '● ';
    dot.style.cssText = 'color:#22c55e; font-size:10px; vertical-align:1px;';
    dot.title = '接続中（管理対象メディア）';
    name.appendChild(dot);
    const displayText = node.customName && !String(node.name || '').includes(node.customName)
      ? `${node.customName} · ${node.name}`
      : node.name;
    name.appendChild(document.createTextNode(displayText));
  } else if (node.kind === 'offline') {
    const dot = document.createElement('span');
    dot.className = 'drive-offline-dot';
    dot.textContent = '○ ';
    dot.style.cssText = 'color:var(--warning, #e67e22); font-size:10px; vertical-align:1px;';
    dot.title = '未接続（キャッシュのみ）';
    name.appendChild(dot);
    name.appendChild(document.createTextNode(node.name));
  } else {
    name.textContent = node.name;
  }

  item.append(toggle, icon, name, ..._ftBadges(node));

  item.addEventListener('click', (e) => {
    if (e.target.closest('.folder-toggle-btn, .folder-inline-unmanage-btn')) return;
    _ftHandleClick(node);
  });
  item.addEventListener('contextmenu', (e) => _ftHandleContextMenu(e, node));
  if (node.isStorage) {
    item.addEventListener('dragover', (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (e.dataTransfer) {
        const isExtFile = !(window._draggingPhotoIds && window._draggingPhotoIds.length > 0) &&
          Array.from(e.dataTransfer.types || []).includes('Files');
        e.dataTransfer.dropEffect = isExtFile ? 'copy' : 'move';
      }
      item.classList.add('drag-over-storage');
    });
    item.addEventListener('dragleave', (e) => {
      if (!item.contains(e.relatedTarget)) {
        item.classList.remove('drag-over-storage');
      }
    });
    item.addEventListener('drop', async (e) => {
      e.preventDefault();
      e.stopPropagation();
      item.classList.remove('drag-over-storage');
      const overlay = document.getElementById('dragDropOverlay');
      if (overlay) overlay.style.display = 'none';

      let explicitIds = null;
      if (e.dataTransfer) {
        const raw = e.dataTransfer.getData('application/x-photomanager-photos') || e.dataTransfer.getData('text/plain');
        if (raw) {
          try {
            const parsed = JSON.parse(raw);
            if (Array.isArray(parsed)) explicitIds = parsed;
          } catch (_err) {
            // JSONでない場合は window._draggingPhotoIds を使用
          }
        }
      }

      const isInternalCardDrag = Boolean(
        (explicitIds && explicitIds.length > 0) ||
        (window._draggingPhotoIds && window._draggingPhotoIds.length > 0)
      );
      if (
        !isInternalCardDrag &&
        e.dataTransfer &&
        Array.from(e.dataTransfer.types || []).includes('Files') &&
        typeof window.extractDroppedFilesWithPaths === 'function' &&
        typeof window.handleExternalFilesOrFoldersToLoome === 'function'
      ) {
        const { items } = await window.extractDroppedFilesWithPaths(e.dataTransfer);
        await window.handleExternalFilesOrFoldersToLoome(items, node.path, node.name);
        return;
      }

      if (typeof window.handleDropPhotosToStorageFolder === 'function') {
        window.handleDropPhotosToStorageFolder(node.path, node.name, explicitIds);
      }
    });
  }
  if (node.hasChildren) {
    toggle.addEventListener('click', (e) => {
      e.stopPropagation();
      _ftToggle(node, li);
    });
  }

  li.appendChild(item);
  if (isExpanded) li.appendChild(_ftBuildChildrenUl(node));
  return li;
}

function _ftBuildChildrenUl(node) {
  const ul = document.createElement('ul');
  ul.className = 'folder-tree-children';

  const data = folderTreeState.childrenData.get(node.key);
  if (data) {
    _ftFillChildren(ul, node, data);
    return ul;
  }

  ul.appendChild(_ftHintLi('読み込み中...'));
  _ftFetchChildren(node)
    .then((d) => {
      if (!ul.isConnected) return;  // 再描画済みの古い要素には反映しない
      ul.replaceChildren();
      _ftFillChildren(ul, node, d);
    })
    .catch((err) => {
      console.error('フォルダツリー: 子フォルダ取得エラー', node.path, err);
      if (ul.isConnected) ul.replaceChildren(_ftHintLi('読み込みに失敗しました'));
    });
  return ul;
}

function _ftFillChildren(ul, node, data) {
  const children = (data && data.children) || [];
  if (children.length === 0) {
    ul.appendChild(_ftHintLi('サブフォルダはありません'));
    return;
  }
  const frag = document.createDocumentFragment();
  children.forEach(c => frag.appendChild(_ftBuildNodeLi(_ftChildNode(node, c))));
  ul.appendChild(frag);
  syncFolderTreeFilterStates();
}

/** 指定キー自身とその配下の展開状態を破棄する */
function _ftCollapseKey(key) {
  for (const k of Array.from(folderTreeState.expanded.keys())) {
    if (k === key || k.startsWith(key + '\\')) folderTreeState.expanded.delete(k);
  }
}

/** ▶/▼ による開閉（そのノードの子だけを差し替え、ツリー全体は描画し直さない） */
function _ftToggle(node, li) {
  const toggle = li.querySelector(':scope > .folder-tree-item > .folder-toggle-btn');
  const icon = li.querySelector(':scope > .folder-tree-item > .folder-tree-icon');
  const existing = li.querySelector(':scope > .folder-tree-children');
  const willExpand = !folderTreeState.expanded.has(node.key);

  if (willExpand) {
    folderTreeState.expanded.set(node.key, node);
    li.appendChild(_ftBuildChildrenUl(node));
  } else {
    _ftCollapseKey(node.key);
    if (existing) existing.remove();
  }
  if (toggle) {
    toggle.classList.toggle('collapsed', !willExpand);
    toggle.textContent = willExpand ? '▼' : '▶';
    toggle.title = willExpand ? '折りたたむ' : '展開';
  }
  if (icon) icon.innerHTML = _ftIcon(node, willExpand);
  syncFolderTreeFilterStates();
}

/* --------------------------------------------------------------------------
   操作
   -------------------------------------------------------------------------- */
/** 左クリック: 1回目でそのフォルダ（配下含む）に絞り込み、2回目で除外絞り込み、3回目で解除 */
function _ftHandleClick(node) {
  if (node.foreignLoome) {
    if (typeof window.openForeignLoomeModal === 'function') {
      window.openForeignLoomeModal(node);
    }
    return;
  }
  const current = _ftFilterState(node);
  if (current === 'include') {
    // 2回目: 除外絞り込み
    setFilter('folder_exclude', node.path, `除外: ${node.name}`, { volumeSerial: node.volumeSerial || null, serialMode: node.serialMode || 'any', isOffline: !!node.isOffline });
    return;
  }
  if (current === 'exclude') {
    // 3回目: 解除
    setFilter('all', null, 'すべての写真');
    return;
  }
  // 1回目: 通常絞り込み（管理外フォルダでキャンセルされた際に元のフィルタへ戻せるよう直前の状態を保持）
  const prevFilter = state.currentFilter
    ? { ...state.currentFilter }
    : { type: 'all', value: null, titleText: 'すべての写真' };
  let prefix = '';
  if (node.isOffline) prefix = '[未接続] ';
  else if (node.isMissing) prefix = '[消失] ';
  else if (node.status === 'ignored') prefix = '[除外] ';
  else if (node.status === 'unmanaged' && !node.hasManaged && !node.isStorage) prefix = '[未登録] ';
  setFilter('folder', node.path, `${prefix}${node.name}`, { volumeSerial: node.volumeSerial || null, serialMode: node.serialMode || 'any', isOffline: !!node.isOffline });

  // 接続中の場合、実フォルダが削除（消失）されていてもバックグラウンドで差分・リンク整理または管理登録判定を実行
  if (!node.isOffline && typeof checkAndPromptFolderRefresh === 'function') {
    checkAndPromptFolderRefresh(node.path, node.name, { ...node, _prevFilter: prevFilter });
  }
}

/** 右クリック: フォルダ・ドライブ・ショートカット共通のコンテキストメニューを開く */
function _ftHandleContextMenu(e, node) {
  if (node.foreignLoome) {
    e.preventDefault();
    e.stopPropagation();
    if (typeof window.openForeignLoomeModal === 'function') {
      window.openForeignLoomeModal(node);
    }
    return;
  }
  e.preventDefault();
  e.stopPropagation();
  const directCnt = Number(node.count || 0);
  const totalCnt = Number(node.total || 0);
  const subCnt = node.subCount !== undefined
    ? Number(node.subCount || 0)
    : Math.max(0, totalCnt - directCnt);
  openFolderContextMenu(e.clientX, e.clientY, {
    name: node.name,
    fullPath: node.path,
    status: node.status,
    kind: node.kind,
    isMissing: !!node.isMissing,
    isOffline: !!node.isOffline,
    count: directCnt,
    subCount: subCnt,
    totalCount: totalCnt,
    hasManaged: node.hasManaged,
    hasChildren: !!node.hasChildren,
    isStorage: !!node.isStorage,
    isStorageRoot: !!node.isStorageRoot,
    isPrimaryLoome: node.isPrimaryLoome !== undefined ? !!node.isPrimaryLoome : !node.volumeSerial,
    loomeEnabled: !!node.loomeEnabled,
    driveLetter: node.letter || '',
    volumeSerial: node.volumeSerial || null,
    serialMode: node.serialMode || 'any',
    volumeLabel: node.label || '',
    customName: node.customName || '',
    shortSerial: node.shortSerial || '',
    letter: node.letter || '',
  });
}

/**
 * 指定フォルダが見えるよう、祖先ノードを展開状態にする（描画はしない）。
 * 対象を含むルートのうち最も深いもの（ショートカット → ドライブ → 未接続の順で同じ深さなら先勝ち）を使う。
 * 展開状態が変わった場合は true を返す。
 */
function _ftExpandAncestors(path) {
  const target = _ftNormPath(path);
  let root = null;
  let rootLen = -1;
  _ftRootNodes().forEach((r) => {
    const rp = _ftNormPath(r.path);
    if ((target === rp || target.startsWith(rp + '\\')) && rp.length > rootLen) {
      root = r;
      rootLen = rp.length;
    }
  });
  if (!root || target === _ftNormPath(root.path)) return false;

  let changed = false;
  if (!folderTreeState.expanded.has(root.key)) {
    folderTreeState.expanded.set(root.key, root);
    changed = true;
  }
  const rootBase = String(root.path).replace(/\//g, '\\').replace(/\\+$/, '');
  const segments = String(path).replace(/\//g, '\\').replace(/\\+$/, '')
    .slice(rootBase.length).split('\\').filter(Boolean);
  let acc = rootBase;
  for (let i = 0; i < segments.length - 1; i++) {
    acc += '\\' + segments[i];
    const key = _ftKey(root.scope, acc);
    if (!folderTreeState.expanded.has(key)) {
      folderTreeState.expanded.set(key, {
        kind: 'folder', scope: root.scope, key, name: segments[i], path: acc,
        isOffline: root.isOffline, volumeSerial: root.volumeSerial, serialMode: root.serialMode,
      });
      changed = true;
    }
  }
  return changed;
}

/** 指定フォルダの行がツリー上に表示されているか */
function _ftIsVisible(path) {
  if (!elements.folderList) return false;
  const target = _ftNormPath(path);
  return Array.from(elements.folderList.querySelectorAll('.folder-tree-item'))
    .some(el => _ftNormPath(el.dataset.filterValue) === target);
}

/** フォルダ絞り込み時（プリセット適用など）に、そのフォルダまでツリーを開いて表示する */
function revealFolderInTree(path) {
  if (!path || !folderTreeState.roots || _ftIsVisible(path)) return;
  if (_ftExpandAncestors(path)) renderFolderTree();
}

/** 「展開」ボタン: 管理中のフォルダがすべて見えるところまで開く */
function expandFolderTreeToManaged() {
  if (!folderTreeState.roots) return;
  let changed = false;
  (state.rawFoldersData || []).forEach((f) => {
    if (f.status === 'managed' && f.count > 0 && f.directory_path) {
      if (_ftExpandAncestors(f.directory_path)) changed = true;
    }
  });
  if (changed) renderFolderTree();
}

/** 「閉じる」ボタン: すべて折りたたむ */
function collapseFolderTree() {
  folderTreeState.expanded.clear();
  renderFolderTree();
}

/* --------------------------------------------------------------------------
   スキャン進捗表示 ＆ スキャン実行（DOM非依存・グローバル進捗バー連動）
   -------------------------------------------------------------------------- */
let _ftScanPollTimer = null;
let _ftLastTreeRefreshTime = 0;
let _activeScanningPath = null;
let _inlineScanProgressEl = null;

/**
 * フォルダツリー内から指定パスに対応する .folder-tree-item 要素を探す
 */
function _ftFindItemByPath(folderPath) {
  if (!folderPath) return null;
  const targetNorm = _ftNormPath(folderPath);
  const items = document.querySelectorAll('#folderList .folder-tree-item');
  for (const it of items) {
    if (_ftNormPath(it.dataset.filterValue) === targetNorm) {
      return it;
    }
  }
  return null;
}

/**
 * インラインプログレス要素とスキャン対象ハイライトを解除する
 */
function _ftRemoveInlineScanProgress() {
  if (_inlineScanProgressEl && _inlineScanProgressEl.parentElement) {
    _inlineScanProgressEl.remove();
  }
  document.querySelectorAll('#folderList .is-scanning-target').forEach(el => {
    el.classList.remove('is-scanning-target');
  });
}

function _ftRenderScanProgress(status) {
  const card = elements.folderScanProgressCard;
  const banner = elements.globalScanBanner;

  if (!status || !status.is_scanning) {
    if (card) card.style.display = 'none';
    document.body.classList.remove('has-scan-banner');
    _ftRemoveInlineScanProgress();
    _activeScanningPath = null;
    if (typeof clearGlobalActivity === 'function') {
      clearGlobalActivity('scan');
    } else if (banner) {
      banner.style.display = 'none';
    }
    return;
  }

  document.body.classList.add('has-scan-banner');
  if (card) card.style.display = 'none';
  _ftRemoveInlineScanProgress();

  const scanFolder = status.folder_path || _activeScanningPath;
  const targetItem = _ftFindItemByPath(scanFolder);
  if (targetItem) {
    targetItem.classList.add('is-scanning-target');
  }

  if (status.phase === 'listing') {
    const listingText = t('scan.listing', '写真ファイルを検索中...');
    if (typeof setGlobalActivity === 'function') {
      setGlobalActivity('scan', {
        title: listingText,
        countText: '',
        percent: null,
        filename: status.folder_path || '',
        indeterminate: true,
      });
    }
  } else if (status.phase === 'exifless_dedup') {
    const total = status.total_files || 0;
    const current = (status.scanned !== undefined ? status.scanned : status.scanned_files) || 0;
    const pct = total > 0 ? Math.min(100, Math.round((current / total) * 100)) : null;
    if (typeof setGlobalActivity === 'function') {
      setGlobalActivity('scan', {
        title: 'Exifなし画像の識別キー更新・重複統合中...',
        countText: total > 0 ? `${current.toLocaleString()} / ${total.toLocaleString()} 枚` : '',
        percent: pct,
        filename: status.current_file || '',
        indeterminate: total === 0,
      });
    }
  } else if (status.phase === 'stacks') {
    const stackText = t('scan.stacks', '連写・露出グループ化中...');
    if (typeof setGlobalActivity === 'function') {
      setGlobalActivity('scan', {
        title: stackText,
        countText: '',
        percent: null,
        filename: '',
        indeterminate: true,
      });
    }
  } else {
    const total = status.total_files || 0;
    const current = (status.scanned !== undefined ? status.scanned : status.scanned_files) || 0;
    const pct = typeof status.percent === 'number' && status.percent >= 0
      ? status.percent
      : (total > 0 ? Math.min(100, Math.round((current / total) * 100)) : 0);
    const scanTitle = t('scan.in_progress', '写真スキャン中...');
    const countText = total > 0
      ? `${current.toLocaleString()} / ${total.toLocaleString()} 枚`
      : `${current.toLocaleString()} 枚`;
    const fileName = status.current_file || status.folder_path || '';

    if (typeof setGlobalActivity === 'function') {
      setGlobalActivity('scan', {
        title: scanTitle,
        countText,
        percent: total > 0 ? pct : null,
        filename: fileName,
        indeterminate: total === 0,
      });
    }
  }
}

let _ftScanPollSessionId = 0;

function _ftStartScanPolling() {
  _ftStopScanPolling();
  const pollId = ++_ftScanPollSessionId;
  _ftLastTreeRefreshTime = Date.now();

  fetch('/api/scan/status')
    .then(r => r.ok ? r.json() : null)
    .then(s => {
      if (pollId !== _ftScanPollSessionId || !_ftScanPollTimer) return;
      if (s && s.is_scanning) _ftRenderScanProgress(s);
    })
    .catch(() => {});

  let scanPollFailCount = 0;
  _ftScanPollTimer = setInterval(async () => {
    if (pollId !== _ftScanPollSessionId) return;
    try {
      const res = await fetch('/api/scan/status');
      if (pollId !== _ftScanPollSessionId || !_ftScanPollTimer) return;
      if (!res.ok) {
        if (++scanPollFailCount >= 5) _ftStopScanPolling();
        return;
      }
      scanPollFailCount = 0;
      const status = await res.json();
      if (pollId !== _ftScanPollSessionId || !_ftScanPollTimer) return;
      if (status.is_scanning) {
        _ftRenderScanProgress(status);

        // スキャン中、2秒ごとにフォルダツリー枚数をリアルタイム更新！
        const now = Date.now();
        if (now - _ftLastTreeRefreshTime >= 2000) {
          _ftLastTreeRefreshTime = now;
          refreshFolderTree();
        }
      } else {
        _ftStopScanPolling();
        _ftRenderScanProgress(null);
        refreshFolderTree();
      }
    } catch (_) {
      if (++scanPollFailCount >= 5) _ftStopScanPolling();
    }
  }, 250);
}

function _ftStopScanPolling() {
  _ftScanPollSessionId++;
  if (_ftScanPollTimer) {
    clearInterval(_ftScanPollTimer);
    _ftScanPollTimer = null;
  }
}

let _ftAiPollTimer = null;
let _ftAiPollSessionId = 0;

function _ftRenderAiProgress(status) {
  const card = elements.folderScanProgressCard;
  if (card) card.style.display = 'none';

  if (!status || !status.is_running) {
    if (typeof clearGlobalActivity === 'function') {
      clearGlobalActivity('ai');
    }
    return;
  }

  const total = status.total_count || 0;
  const current = status.processed_count || 0;
  const pct = typeof status.percent === 'number' && status.percent >= 0
    ? Math.min(100, Math.round(status.percent))
    : (total > 0 ? Math.min(100, Math.round((current / total) * 100)) : 0);
  const aiTitle = status.color_only
    ? t('ai.color_retagging', 'AIカラータグ再判定中...')
    : t('ai.auto_tagging', 'AI自動タグ付け中...');
  const countText = total > 0
    ? `${current.toLocaleString()} / ${total.toLocaleString()} 枚`
    : t('common.preparing', '準備中...');
  const fileName = status.current_file || status.folder_path || '';

  if (typeof setGlobalActivity === 'function') {
    setGlobalActivity('ai', {
      title: aiTitle,
      countText,
      percent: total > 0 ? pct : null,
      filename: fileName,
      indeterminate: total === 0,
      onCancel: async () => {
        try {
          await fetch('/api/ai/cancel', { method: 'POST' });
          if (typeof showToast === 'function') {
            showToast(t('ai.cancel_requested', 'AIタグ付けの中断を要求しました'), 'info');
          }
        } catch (_) {}
      },
    });
  }
}

function startAiProgressPolling() {
  if (_ftAiPollTimer) {
    clearInterval(_ftAiPollTimer);
    _ftAiPollTimer = null;
  }
  const aiPollId = ++_ftAiPollSessionId;
  let lastRunningStatus = null;

  let aiPollFailCount = 0;
  const stopAiTimer = () => {
    _ftAiPollSessionId++;
    if (_ftAiPollTimer) {
      clearInterval(_ftAiPollTimer);
      _ftAiPollTimer = null;
    }
  };

  const checkStatus = async () => {
    if (aiPollId !== _ftAiPollSessionId) return;
    try {
      const res = await fetch('/api/ai/status');
      if (aiPollId !== _ftAiPollSessionId) return;
      if (!res.ok) {
        if (++aiPollFailCount >= 5) stopAiTimer();
        return;
      }
      aiPollFailCount = 0;
      const status = await res.json();
      if (aiPollId !== _ftAiPollSessionId) return;
      if (status.is_running) {
        lastRunningStatus = status;
        _ftRenderAiProgress(status);
      } else {
        stopAiTimer();
        _ftRenderAiProgress(null);
        await Promise.all([
          typeof fetchPhotos === 'function' ? fetchPhotos() : Promise.resolve(),
          typeof fetchTags === 'function' ? fetchTags() : Promise.resolve(),
        ]);
        if (state.selectedPhotoIds && state.selectedPhotoIds.size > 1 && typeof updateInspectorView === 'function') {
          updateInspectorView();
        } else if (state.activeInspectorPhotoId && typeof showSingleInspector === 'function') {
          const activePhoto = state.photos.find(p => p.id === state.activeInspectorPhotoId);
          if (activePhoto) showSingleInspector(activePhoto);
        } else if (typeof updateInspectorView === 'function') {
          updateInspectorView();
        }
        if (state.currentPhotoIndex >= 0 && state.photos[state.currentPhotoIndex] && typeof renderLightboxTags === 'function') {
          renderLightboxTags(state.photos[state.currentPhotoIndex]);
        }
        const finalInfo = lastRunningStatus || status;
        if (typeof showToast === 'function' && (finalInfo.processed_count > 0 || finalInfo.total_count > 0)) {
          if (finalInfo.color_only) {
            showToast(
              `AIカラータグの再判定が完了しました（${finalInfo.processed_count || finalInfo.total_count}枚処理 / ${status.tagged_count ?? finalInfo.tagged_count ?? 0}枚に色タグ付与）`,
              'success',
              3200
            );
          } else {
            showToast(
              `AI自動タグ付けが完了しました（${finalInfo.processed_count || finalInfo.total_count}枚処理 / ${status.tagged_count ?? finalInfo.tagged_count ?? 0}枚にタグ付与）`,
              'success',
              3200
            );
          }
        }
      }
    } catch (_) {
      if (++aiPollFailCount >= 5) stopAiTimer();
    }
  };

  checkStatus();
  _ftAiPollTimer = setInterval(checkStatus, 400);
}
window.startAiProgressPolling = startAiProgressPolling;

function _ftStartAiPolling() {
  startAiProgressPolling();
}

/**
 * フォルダスキャン実行（共通 / diffOnly=true 時は変更ディレクトリのみピンポイント更新）
 */
async function executeScan(folderPath, recursive = true, cleanupOrphans = false, volumeSerial = null, options = {}) {
  if (!folderPath) {
    showToast('フォルダパスが指定されていません', 'warning');
    return;
  }
  const diffOnly = Boolean(options && options.diffOnly);
  const autoAi = (localStorage.getItem('pm_auto_ai_tag') === 'true');

  if (elements.folderPathScanBtn) elements.folderPathScanBtn.disabled = true;

  // 統合アクティビティ・ドックに即座に先行表示 (0遅延フィードバック)
  _activeScanningPath = folderPath;
  const immediateItem = _ftFindItemByPath(folderPath);
  if (immediateItem) {
    immediateItem.classList.add('is-scanning-target');
  }
  if (typeof setGlobalActivity === 'function') {
    setGlobalActivity('scan', {
      title: diffOnly ? '差分を更新中...' : t('scan.preparing', 'スキャン準備中...'),
      countText: '',
      percent: null,
      filename: folderPath,
      indeterminate: true,
    });
  }

  _ftStartScanPolling();

  try {
    const res = await fetch('/api/scan', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        folder_path: folderPath,
        recursive: recursive,
        cleanup_orphans: cleanupOrphans,
        auto_ai_tag: autoAi,
        volume_serial: volumeSerial || null,
        diff_only: diffOnly,
      }),
    });
    const data = await res.json();
    if (!res.ok) {
      throw new Error(data.detail || 'スキャンに失敗しました');
    }

    _ftStopScanPolling();
    _ftRenderScanProgress(null);

    if (elements.folderScanProgressCard) elements.folderScanProgressCard.style.display = 'none';

    const cleaned = data.result ? (data.result.cleaned || 0) : 0;
    const cleanedInfo = cleaned > 0 ? ` / ${cleaned}枚 リンク整理` : '';
    const scanned = data.result ? (data.result.scanned || 0) : 0;
    const updated = data.result ? (data.result.added_or_updated || 0) : 0;
    const burstRepaired = data.result ? (data.result.burst_repaired || 0) : 0;
    const burstRepairedInfo = burstRepaired > 0 ? ` / ${burstRepaired}枚 誤統合修復` : '';
    const exiflessUpd = data.result ? (data.result.exifless_updated || 0) : 0;
    const exiflessMrg = data.result ? (data.result.exifless_merged || 0) : 0;
    const exiflessInfo = (exiflessUpd > 0 || exiflessMrg > 0)
      ? ` / Exifなし画像 ${exiflessUpd}枚識別更新・${exiflessMrg}件統合`
      : '';
    const toastDuration = (exiflessUpd > 0 || exiflessMrg > 0 || burstRepaired > 0) ? 5500 : 3500;
    if (diffOnly) {
      if (updated === 0 && cleaned > 0 && burstRepaired === 0) {
        showToast(`リフレッシュ完了: ${cleaned}枚のリンクを整理しました${exiflessInfo}`, 'success', toastDuration);
      } else if (updated === 0 && cleaned === 0 && burstRepaired > 0) {
        showToast(`リフレッシュ完了: ${burstRepaired}枚の誤統合を分離修復しました${exiflessInfo}`, 'success', toastDuration);
      } else {
        showToast(`リフレッシュ完了: ${updated}枚更新${burstRepairedInfo}${cleanedInfo}${exiflessInfo}`, 'success', toastDuration);
      }
    } else {
      showToast(`スキャン完了: ${scanned}枚検出 (${updated}枚更新${burstRepairedInfo}${cleanedInfo}${exiflessInfo})`, 'success', toastDuration);
    }

    if (typeof refreshAll === 'function') {
      await refreshAll();
    } else {
      await refreshFolderTree();
    }

    if (autoAi && updated > 0) {
      _ftStartAiPolling();
    }
  } catch (err) {
    _ftStopScanPolling();
    _ftRenderScanProgress(null);
    if (elements.folderScanProgressCard) elements.folderScanProgressCard.style.display = 'none';
    showToast(`スキャンエラー: ${err.message}`, 'error');
  } finally {
    _ftStopScanPolling();
    _ftRenderScanProgress(null);
    if (elements.folderPathScanBtn) elements.folderPathScanBtn.disabled = false;
  }
}
window.executeScan = executeScan;

/* --------------------------------------------------------------------------
   UI初期化（AI自動タグトグル / パス直接入力 / DBメンテナンスモーダル）
   -------------------------------------------------------------------------- */
function _ftInitAutoAiToggle() {
  const offBtn = document.getElementById('toggleOfflineVolumesBtn');
  if (offBtn && !offBtn.dataset.bound) {
    offBtn.dataset.bound = 'true';
    offBtn.addEventListener('click', () => {
      folderTreeState.showOfflineVolumes = !folderTreeState.showOfflineVolumes;
      localStorage.setItem('pm_show_offline_volumes', folderTreeState.showOfflineVolumes ? 'true' : 'false');
      renderFolderTree();
      if (typeof showToast === 'function') {
        showToast(
          folderTreeState.showOfflineVolumes
            ? '未接続メディア（キャッシュのみ）を一覧に表示しました'
            : '未接続メディア（キャッシュのみ）を非表示にしました',
          'info',
          1800
        );
      }
    });
  }
  const btn = elements.folderAutoAiToggleBtn;
  if (!btn) return;
  const isAuto = localStorage.getItem('pm_auto_ai_tag') === 'true';
  const updateUi = (on) => {
    btn.classList.toggle('active', on);
    btn.textContent = on ? 'AI: ON' : 'AI: OFF';
    btn.title = on
      ? 'スキャン完了後にAI自動タグ付けを実行します（クリックでOFF）'
      : 'スキャン完了後にAI自動タグ付けを実行しません（クリックでON）';
  };
  updateUi(isAuto);
  btn.addEventListener('click', () => {
    const current = localStorage.getItem('pm_auto_ai_tag') === 'true';
    const next = !current;
    localStorage.setItem('pm_auto_ai_tag', next ? 'true' : 'false');
    updateUi(next);
    showToast(next ? 'スキャン後のAI自動タグ付けを有効にしました' : 'スキャン後のAI自動タグ付けを無効にしました', 'info');
  });
}

function _ftInitPathInput() {
  const input = elements.folderPathInput;
  const btn = elements.folderPathScanBtn;
  if (!input || !btn) return;

  const doScanFromInput = async () => {
    const raw = (input.value || '').trim();
    if (!raw) {
      showToast('フォルダのパスを入力してください', 'warning');
      input.focus();
      return;
    }
    // ドライブ直下の警告
    if (/^[a-zA-Z]:\\?$/.test(raw)) {
      const confirmed = typeof showConfirmModal === 'function'
        ? await showConfirmModal({
            title: 'ドライブ全体のスキャン確認',
            subtitle: '広範囲のサブフォルダ再帰スキャン',
            icon: 'folder-refresh',
            targetName: raw,
            headingSuffix: 'はドライブ全体です。スキャンを開始しますか？',
            subPath: raw,
            descriptionLines: [
              '配下のすべてのサブフォルダをスキャンするため、時間がかかる場合があります。',
            ],
            confirmText: 'スキャンを開始',
            confirmVariant: 'primary',
          })
        : confirm(`「${raw}」はドライブ全体です。配下のすべてのサブフォルダをスキャンすると時間がかかる場合があります。\n\nスキャンを開始しますか？`);
      if (!confirmed) {
        return;
      }
    }
    executeScan(raw, true, false);
  };

  btn.addEventListener('click', doScanFromInput);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      doScanFromInput();
    }
  });
}

function _ftInitDbMaintenanceModal() {
  const openBtn = elements.folderDbMaintenanceBtn;
  const modal = elements.dbMaintenanceModal;
  const closeBtn = elements.closeDbMaintenanceModalBtn;
  const footerCloseBtn = elements.closeDbMaintenanceFooterBtn;
  if (!openBtn || !modal) return;

  const loadStats = async () => {
    try {
      const res = await fetch('/api/database/stats');
      if (!res.ok) return;
      const data = await res.json();
      const stats = data.stats || data;
      if (elements.dbMaintPhotoCount) {
        elements.dbMaintPhotoCount.textContent = `${Number(stats.photo_count || 0).toLocaleString()} 枚`;
      }
      if (elements.dbMaintDbSize) {
        elements.dbMaintDbSize.textContent = stats.file_size_formatted || formatBytes(stats.file_size);
      }
      if (elements.dbMaintThumbCount) {
        elements.dbMaintThumbCount.textContent = `${Number(stats.thumbnail_count || 0).toLocaleString()} 件`;
      }
      if (elements.dbMaintWalSize) {
        const pct = stats.reclaimable_percent ? ` (${stats.reclaimable_percent}%)` : '';
        elements.dbMaintWalSize.textContent = `${stats.freelist_size_formatted || '0 B'}${pct}`;
      }
      if (elements.dbMaintBackupInfoText) {
        const bi = stats.backup_info;
        if (bi && bi.latest) {
          elements.dbMaintBackupInfoText.textContent = `最新: ${bi.latest.created_at_short || bi.latest.filename} (${bi.latest.size_formatted}) / 全${bi.count}世代保存中`;
        } else {
          elements.dbMaintBackupInfoText.textContent = 'バックアップ: まだ作成されていません';
        }
      }
    } catch (e) {
      console.error('DB統計の取得に失敗しました', e);
    }
  };

  // --- 右ペイン: タグツリーエディタ描画 & ドラッグ＆ドロップ階層変更 ---
  let draggedTagNode = null;

  const expandTagAncestorsInAllTrees = (fullTagPath) => {
    if (!fullTagPath) return;
    if (!state.settingsTagTreeExpandedPaths) state.settingsTagTreeExpandedPaths = new Set();
    if (!state.expandedTagPaths) state.expandedTagPaths = new Set();
    if (!state.inspectorQuickTreeExpandedPaths) state.inspectorQuickTreeExpandedPaths = new Set();
    const parts = fullTagPath.split('/').map(p => p.trim()).filter(Boolean);
    if (parts.length > 1) {
      let cur = '';
      for (let i = 0; i < parts.length - 1; i++) {
        cur = cur ? `${cur}/${parts[i]}` : parts[i];
        state.settingsTagTreeExpandedPaths.add(cur);
        state.expandedTagPaths.add(cur);
        state.inspectorQuickTreeExpandedPaths.add(cur);
      }
    }
  };

  const _fallbackPruneTags = (tags, removedTag) => {
    if (!Array.isArray(tags) || !removedTag) return tags || [];
    const prefix = removedTag + '/';
    let remaining = tags.filter(t => t !== removedTag && !t.startsWith(prefix));
    const parts = removedTag.split('/').map(p => p.trim()).filter(Boolean);
    for (let i = parts.length - 1; i >= 1; i--) {
      const anc = parts.slice(0, i).join('/');
      if (!remaining.some(t => t.startsWith(anc + '/'))) {
        remaining = remaining.filter(t => t !== anc);
      }
    }
    return remaining;
  };

  const replaceTagPrefixInLocalPhotos = (oldPrefix, newPrefix) => {
    if (!Array.isArray(state.photos) || !oldPrefix) return;
    const oldParts = oldPrefix.split('/').map(p => p.trim()).filter(Boolean);
    const oldAncestors = [];
    for (let i = 0; i < oldParts.length - 1; i++) {
      oldAncestors.push(oldParts.slice(0, i + 1).join('/'));
    }
    const newAncestors = [];
    if (newPrefix) {
      const parts = newPrefix.split('/').map(p => p.trim()).filter(Boolean);
      for (let i = 0; i < parts.length - 1; i++) {
        newAncestors.push(parts.slice(0, i + 1).join('/'));
      }
    }

    // トップレベル写真＋スタックメンバー＋ライトボックス展開スタックの全インスタンスを収集
    const targets = new Set();
    state.photos.forEach(p => {
      if (!p) return;
      targets.add(p);
      if (Array.isArray(p.stack_photos)) {
        p.stack_photos.forEach(sp => { if (sp) targets.add(sp); });
      }
    });
    if (Array.isArray(state.currentLightboxStackPhotos)) {
      state.currentLightboxStackPhotos.forEach(sp => { if (sp) targets.add(sp); });
    }

    targets.forEach(p => {
      if (!Array.isArray(p.tags)) return;
      const hadMatch = p.tags.some(t => t === oldPrefix || t.startsWith(oldPrefix + '/'));
      if (!hadMatch) return;
      if (!newPrefix) {
        // 削除時: 対象および子孫を除去し、孤児になった祖先タグも自動クリーンアップ
        p.tags = typeof pruneRemovedTagFromArray === 'function'
          ? pruneRemovedTagFromArray(p.tags, oldPrefix)
          : _fallbackPruneTags(p.tags, oldPrefix);
        if (Array.isArray(p.tag_details)) {
          if (typeof pruneRemovedTagDetailsFromArray === 'function') {
            p.tag_details = pruneRemovedTagDetailsFromArray(p.tag_details, oldPrefix);
          } else {
            const validSet = new Set(p.tags);
            p.tag_details = p.tag_details.filter(d => validSet.has(d.tag));
          }
        }
      } else {
        // リネーム・移動時: プレフィックス置換 + 旧孤児祖先掃除 + 新祖先展開
        const nextTags = new Set();
        p.tags.forEach(t => {
          if (t === oldPrefix) nextTags.add(newPrefix);
          else if (t.startsWith(oldPrefix + '/')) nextTags.add(newPrefix + t.slice(oldPrefix.length));
          else nextTags.add(t);
        });
        newAncestors.forEach(anc => nextTags.add(anc));
        for (let i = oldAncestors.length - 1; i >= 0; i--) {
          const anc = oldAncestors[i];
          if (newAncestors.includes(anc) || anc === newPrefix) continue;
          const hasChild = Array.from(nextTags).some(t => t.startsWith(anc + '/'));
          if (!hasChild) nextTags.delete(anc);
        }
        p.tags = Array.from(nextTags);

        if (Array.isArray(p.tag_details)) {
          const detailMap = new Map();
          p.tag_details.forEach(d => {
            let tName = d.tag;
            if (tName === oldPrefix) tName = newPrefix;
            else if (tName && tName.startsWith(oldPrefix + '/')) tName = newPrefix + tName.slice(oldPrefix.length);
            if (tName && nextTags.has(tName)) {
              detailMap.set(tName, { ...d, tag: tName });
            }
          });
          newAncestors.forEach(anc => {
            if (!detailMap.has(anc)) {
              detailMap.set(anc, { tag: anc, source: 'manual', confidence: 1.0 });
            }
          });
          p.tag_details = Array.from(detailMap.values());
        }
      }
    });
    if (typeof rebuildPhotoByIdIndex === 'function') {
      rebuildPhotoByIdIndex();
    }
  };

  const syncAfterTagMutation = async (apiResponseData = null) => {
    // 1. APIレスポンスに最新タグ集計が含まれていれば0msで即時反映、なければ /api/tags を取得
    if (apiResponseData && Array.isArray(apiResponseData.tags) && typeof window.applyTagsSummaryData === 'function') {
      window.applyTagsSummaryData(apiResponseData);
    } else if (typeof fetchTags === 'function') {
      await fetchTags();
    }
    renderSettingsTagTreeEditor();
    if (typeof renderPhotoGrid === 'function') {
      renderPhotoGrid();
    }
    if (state.selectedPhotoIds && state.selectedPhotoIds.size > 1 && typeof showBatchInspector === 'function') {
      showBatchInspector();
    } else if (state.activeInspectorPhotoId && typeof showSingleInspector === 'function') {
      const p = typeof findPhotoByIdAnywhere === 'function'
        ? findPhotoByIdAnywhere(state.activeInspectorPhotoId)
        : state.photos.find(x => x.id === state.activeInspectorPhotoId);
      if (p) showSingleInspector(p);
    }
    if (state.currentPhotoIndex >= 0 && typeof renderLightboxTags === 'function') {
      const lbPhoto = typeof getCurrentLightboxPhoto === 'function'
        ? getCurrentLightboxPhoto()
        : state.photos[state.currentPhotoIndex];
      if (lbPhoto) renderLightboxTags(lbPhoto);
    }

    // 2. 写真一覧のDB再取得で全状態（フィルタ除外・インスペクタ・ライトボックス）を完全同期
    if (typeof fetchPhotos === 'function') {
      await fetchPhotos().catch(err => console.warn('タグ変更後の写真同期エラー:', err));
    }
  };

  const executeTagMoveOrRename = async (oldFullPath, newFullPath, successMsg) => {
    try {
      const res = await fetch(`/api/tags/${encodeURIComponent(oldFullPath)}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ new_tag: newFullPath }),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.detail || 'タグの更新に失敗しました');
      }
      // 移動先の親階層を全ツリー（設定・左サイドバー・右インスペクタ）で展開状態にする
      expandTagAncestorsInAllTrees(newFullPath);
      if (state.settingsTagTreeExpandedPaths && state.settingsTagTreeExpandedPaths.has(oldFullPath)) {
        state.settingsTagTreeExpandedPaths.delete(oldFullPath);
        state.settingsTagTreeExpandedPaths.add(newFullPath);
      }
      if (state.expandedTagPaths && state.expandedTagPaths.has(oldFullPath)) {
        state.expandedTagPaths.delete(oldFullPath);
        state.expandedTagPaths.add(newFullPath);
      }
      // 適用中フィルタに旧タグが含まれていれば新タグへ引き継ぐ
      if (state.tagFilters && state.tagFilters.size > 0) {
        for (const [k, mode] of Array.from(state.tagFilters.entries())) {
          if (k === oldFullPath) {
            state.tagFilters.delete(k);
            state.tagFilters.set(newFullPath, mode);
          } else if (k.startsWith(oldFullPath + '/')) {
            state.tagFilters.delete(k);
            state.tagFilters.set(newFullPath + k.slice(oldFullPath.length), mode);
          }
        }
      }
      replaceTagPrefixInLocalPhotos(oldFullPath, newFullPath);
      await syncAfterTagMutation(data);
      if (typeof fetchFilterPresets === 'function') {
        fetchFilterPresets().catch(() => {});
      }
      if (typeof showToast === 'function') {
        showToast(successMsg || `タグを「${newFullPath}」に更新しました`, 'success', 2600);
      }
      return true;
    } catch (err) {
      if (typeof showToast === 'function') {
        showToast(`エラー: ${err.message}`, 'error', 3200);
      } else {
        console.error('[FOLDER_TREE] タグ更新エラー:', err);
      }
      return false;
    }
  };

  const executeCreateNewTag = async (fullTag) => {
    const cleanTag = (fullTag || '').replace(/^\/+|\/+$/g, '').trim();
    if (!cleanTag) return false;
    try {
      const res = await fetch('/api/tags/create', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tag: cleanTag }),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.detail || 'タグの作成に失敗しました');
      }
      expandTagAncestorsInAllTrees(cleanTag);
      await syncAfterTagMutation(data);
      if (typeof showToast === 'function') {
        showToast(`タグ「${cleanTag}」を作成しました`, 'success', 2200);
      }
      return true;
    } catch (err) {
      if (typeof showToast === 'function') {
        showToast(`エラー: ${err.message}`, 'error', 3000);
      }
      return false;
    }
  };

  function renderSettingsTagTreeEditor() {
    const container = elements.settingsTagTreeContainer || document.getElementById('settingsTagTreeContainer');
    if (!container) return;
    container.innerHTML = '';

    if (!state.settingsTagTreeExpandedPaths) {
      state.settingsTagTreeExpandedPaths = new Set();
    }

    const tb = window.TetheractCore && window.TetheractCore.TreeBuilder;
    const manualTags = (tb && typeof tb.filterTagsForPcTree === 'function')
      ? tb.filterTagsForPcTree(state.availableTags || [], {
          sourceFilter: 'manual_only',
          colorTagMap: typeof COLOR_TAG_MAP !== 'undefined' ? COLOR_TAG_MAP : null,
        })
      : (state.availableTags || []).filter(t => {
          const isAi = t.source === 'ai';
          const isColor = (typeof COLOR_TAG_MAP !== 'undefined') && ((t.tag || t.name) in COLOR_TAG_MAP);
          return !isAi && !isColor;
        });

    if (manualTags.length === 0) {
      const emptyEl = document.createElement('div');
      emptyEl.className = 'empty-hint';
      emptyEl.style.cssText = 'font-size:0.8rem; padding:16px 10px; text-align:center;';
      emptyEl.textContent = '手動タグはまだ登録されていません。下の入力欄から作成できます。';
      container.appendChild(emptyEl);
      return;
    }

    const settingsSortBtn = document.getElementById('settingsTagSortToggleBtn');
    if (settingsSortBtn) {
      const isCount = Boolean(state.settingsTagSortByCount);
      settingsSortBtn.classList.toggle('active', isCount);
      settingsSortBtn.setAttribute('aria-pressed', isCount ? 'true' : 'false');
      settingsSortBtn.textContent = isCount ? '枚数順' : '名前順';
      if (!settingsSortBtn.dataset.bound) {
        settingsSortBtn.dataset.bound = 'true';
        settingsSortBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          state.settingsTagSortByCount = !state.settingsTagSortByCount;
          renderSettingsTagTreeEditor();
        });
      }
    }

    const treeRoot = typeof buildTagTree === 'function'
      ? buildTagTree(manualTags, { sortByCount: Boolean(state.settingsTagSortByCount) })
      : (tb && typeof tb.buildTagTreeMap === 'function'
          ? tb.buildTagTreeMap(manualTags, { sortByCount: Boolean(state.settingsTagSortByCount) })
          : { children: new Map() });

    function appendInlineChildCreator(targetEl, parentFullPath, parentDisplayName, indent, options = {}) {
      const onCancel = typeof options.onCancel === 'function' ? options.onCancel : null;
      const addRow = document.createElement('div');
      addRow.className = 'inspector-tree-inline-add settings-tree-inline-add';
      addRow.style.paddingLeft = `${indent * 16 + 8}px`;
      addRow.innerHTML = `
        <div class="inspector-tree-inline-left">
          <span class="tree-toggle-spacer"></span>
          <input type="text" class="inspector-tree-inline-input" placeholder="${escapeHtml(parentDisplayName)} の子タグ名..." autocomplete="off">
        </div>
        <button type="button" class="apply-badge inspector-tree-inline-btn">+追加</button>
      `;
      const inputEl = addRow.querySelector('.inspector-tree-inline-input');
      const btnEl = addRow.querySelector('.inspector-tree-inline-btn');
      let isSubmitting = false;
      const submitChild = async () => {
        if (!inputEl || isSubmitting) return;
        const val = inputEl.value.replace(/^\/+|\/+$/g, '').trim();
        if (!val) {
          if (onCancel) onCancel();
          return;
        }
        isSubmitting = true;
        inputEl.value = '';
        await executeCreateNewTag(`${parentFullPath}/${val}`);
      };
      addRow.addEventListener('click', (e) => e.stopPropagation());
      if (btnEl) {
        btnEl.addEventListener('mousedown', (e) => e.stopPropagation());
        btnEl.addEventListener('click', (e) => {
          e.stopPropagation();
          submitChild();
        });
      }
      if (inputEl) {
        inputEl.addEventListener('keydown', (e) => {
          e.stopPropagation();
          if (e.key === 'Enter') {
            e.preventDefault();
            submitChild();
          } else if (e.key === 'Escape' && onCancel) {
            e.preventDefault();
            onCancel();
          }
        });
        if (onCancel) {
          inputEl.addEventListener('blur', () => {
            setTimeout(() => {
              if (isSubmitting || !addRow.isConnected) return;
              if (addRow.contains(document.activeElement)) return;
              if (!inputEl.value.trim()) {
                onCancel();
              }
            }, 120);
          });
        }
      }
      targetEl.appendChild(addRow);
      return { addRow, inputEl };
    }

    function startSettingsInlineRename(itemEl, node) {
      const nameSpan = itemEl.querySelector('.inspector-tree-name');
      if (!nameSpan || itemEl.querySelector('.tag-rename-input')) return;

      const oldName = node.name;
      const input = document.createElement('input');
      input.type = 'text';
      input.className = 'tag-rename-input inspector-tag-rename-input';
      input.value = oldName;

      nameSpan.style.display = 'none';
      nameSpan.parentNode.insertBefore(input, nameSpan.nextSibling);
      input.focus();
      input.select();

      let committed = false;
      async function commitRename() {
        if (committed) return;
        committed = true;
        const newName = input.value.replace(/^\/+|\/+$/g, '').trim();
        if (!newName || newName === oldName) {
          input.remove();
          nameSpan.style.display = '';
          return;
        }
        const parts = node.fullPath.split('/');
        parts[parts.length - 1] = newName;
        const newFullPath = parts.join('/');
        const ok = await executeTagMoveOrRename(
          node.fullPath,
          newFullPath,
          `タグを「${newFullPath}」にリネームしました`
        );
        if (!ok) {
          input.remove();
          nameSpan.style.display = '';
        }
      }

      input.addEventListener('keydown', (e) => {
        e.stopPropagation();
        if (e.key === 'Enter') {
          e.preventDefault();
          commitRename();
        } else if (e.key === 'Escape') {
          committed = true;
          input.remove();
          nameSpan.style.display = '';
        }
      });
      input.addEventListener('blur', () => {
        setTimeout(() => commitRename(), 100);
      });
      input.addEventListener('click', (e) => e.stopPropagation());
    }

    function appendEditorTreeNodes(parentNode, targetEl, indent = 0) {
      parentNode.children.forEach(node => {
        const nodeWrapper = document.createElement('div');
        nodeWrapper.className = 'inspector-tree-node settings-tag-tree-node';

        const hasChildren = node.children.size > 0;
        const isExpanded = state.settingsTagTreeExpandedPaths.has(node.fullPath);

        const item = document.createElement('div');
        item.className = 'inspector-tree-item settings-tag-tree-item';
        item.style.paddingLeft = `${indent * 16 + 8}px`;
        item.setAttribute('draggable', 'true');
        item.dataset.fullPath = node.fullPath;

        let toggleBtnHtml = '<span class="tree-toggle-spacer"></span>';
        if (hasChildren) {
          toggleBtnHtml = `<span class="tree-toggle-btn ${isExpanded ? '' : 'collapsed'}" title="${isExpanded ? '折りたたむ' : '展開する'}">▼</span>`;
        }
        const icon = hasChildren
          ? '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>'
          : '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="2"/><rect x="10" y="10" width="7.5" height="7.5"/><line x1="3.6" y1="3.6" x2="10" y2="10"/><line x1="20.4" y1="3.6" x2="17.5" y2="10"/><line x1="20.4" y1="20.4" x2="17.5" y2="17.5"/><line x1="3.6" y1="20.4" x2="10" y2="17.5"/></svg>';
        const countVal = node.count || 0;
        const shortNameVal = (node.short_name || '').trim();
        const isPinnedVal = Boolean(node.is_pinned);
        const shortBadgeHtml = shortNameVal
          ? `<span class="settings-tag-short-badge" title="スマホ・クイック表示用の略称: ${escapeHtml(shortNameVal)}" style="font-size:0.68rem; color:var(--accent-primary); background:rgba(212,163,115,0.12); border:1px solid rgba(212,163,115,0.3); border-radius:4px; padding:0 5px; margin-left:4px; flex-shrink:0;">📱${escapeHtml(shortNameVal)}</span>`
          : '';
        const pinBtnStyle = isPinnedVal
          ? 'color:#f59e0b; border-color:rgba(245,158,11,0.45); background:rgba(245,158,11,0.12);'
          : '';

        item.innerHTML = `
          <div class="inspector-tree-item-left">
            <span class="settings-tag-drag-handle" title="ドラッグして他のタグ配下やルートへ移動">⋮⋮</span>
            ${toggleBtnHtml}
            <span style="flex-shrink:0; display:inline-flex; align-items:center;">${icon}</span>
            <span class="inspector-tree-name" title="${escapeHtml(node.fullPath)}${node.tag_key ? ' [' + escapeHtml(node.tag_key) + ']' : ''}">${escapeHtml(node.name)}</span>
            ${shortBadgeHtml}
            <span class="inspector-tree-count" title="付与されている写真枚数">${countVal}枚</span>
          </div>
          <div class="inspector-tree-item-actions settings-tag-item-actions">
            <button type="button" class="inspector-tag-edit-btn settings-tag-pin-btn${isPinnedVal ? ' active' : ''}" title="${isPinnedVal ? 'ピン留め解除（クイックタグから外す）' : 'ピン留め（インスペクタ・スマホの上部に常時表示）'}" style="${pinBtnStyle}">${isPinnedVal ? '★' : '☆'}</button>
            <button type="button" class="inspector-tag-edit-btn settings-tag-short-btn" title="スマホ・クイック表示用のショート名（略称）を設定">略称</button>
            <button type="button" class="inspector-tag-edit-btn settings-tag-subadd-btn" title="「${escapeHtml(node.name)}」の子タグを作成">+子</button>
            <button type="button" class="inspector-tag-edit-btn settings-tag-rename-btn" title="タグ「${escapeHtml(node.name)}」の名前を変更">編集</button>
            <button type="button" class="inspector-tag-edit-btn settings-tag-delete-btn" title="タグ「${escapeHtml(node.fullPath)}」をライブラリ全体から削除">削除</button>
          </div>
        `;

        nodeWrapper.appendChild(item);

        const childrenContainer = document.createElement('div');
        childrenContainer.className = `inspector-tree-children${(hasChildren && isExpanded) ? '' : ' hidden'}`;
        if (hasChildren) {
          appendEditorTreeNodes(node, childrenContainer, indent + 1);
        }
        nodeWrapper.appendChild(childrenContainer);

        // --- Drag & Drop イベント ---
        item.addEventListener('dragstart', (e) => {
          if (e.target.closest('input, button')) {
            e.preventDefault();
            return;
          }
          draggedTagNode = { fullPath: node.fullPath, name: node.name };
          window._draggingTagNode = draggedTagNode;
          if (elements.dragDropOverlay) {
            elements.dragDropOverlay.style.display = 'none';
          }
          item.classList.add('dragging');
          if (e.dataTransfer) {
            e.dataTransfer.effectAllowed = 'move';
            e.dataTransfer.setData('text/plain', node.fullPath);
          }
          const rootZone = elements.settingsTagRootDropZone || document.getElementById('settingsTagRootDropZone');
          if (rootZone && node.fullPath.includes('/')) {
            rootZone.classList.add('drop-eligible');
          }
        });

        item.addEventListener('dragend', () => {
          item.classList.remove('dragging');
          draggedTagNode = null;
          window._draggingTagNode = null;
          container.querySelectorAll('.drag-over').forEach(el => el.classList.remove('drag-over'));
          const rootZone = elements.settingsTagRootDropZone || document.getElementById('settingsTagRootDropZone');
          if (rootZone) {
            rootZone.classList.remove('drop-eligible', 'drag-over');
          }
        });

        const getActiveDraggedNode = (e) => {
          if (draggedTagNode && draggedTagNode.fullPath) return draggedTagNode;
          if (window._draggingTagNode && window._draggingTagNode.fullPath) return window._draggingTagNode;
          const dtPath = e && e.dataTransfer ? e.dataTransfer.getData('text/plain') : '';
          if (dtPath) {
            const parts = dtPath.split('/');
            return { fullPath: dtPath, name: parts[parts.length - 1] };
          }
          return null;
        };

        const isValidDropTarget = (e) => {
          const activeSrc = getActiveDraggedNode(e);
          if (!activeSrc) return false;
          if (activeSrc.fullPath === node.fullPath) return false;
          // 自身の子孫へ移動するのは禁止
          if (node.fullPath.startsWith(activeSrc.fullPath + '/')) return false;
          // 既に直下の親である場合は不要
          const srcParent = activeSrc.fullPath.includes('/')
            ? activeSrc.fullPath.slice(0, activeSrc.fullPath.lastIndexOf('/'))
            : '';
          if (srcParent === node.fullPath) return false;
          return true;
        };

        item.addEventListener('dragover', (e) => {
          if (!isValidDropTarget(e)) return;
          e.preventDefault();
          e.stopPropagation();
          if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
          item.classList.add('drag-over');
        });

        item.addEventListener('dragleave', () => {
          item.classList.remove('drag-over');
        });

        item.addEventListener('drop', async (e) => {
          e.preventDefault();
          e.stopPropagation();
          item.classList.remove('drag-over');
          const src = getActiveDraggedNode(e);
          if (!src || !isValidDropTarget(e)) return;
          draggedTagNode = null;
          window._draggingTagNode = null;
          const newFullPath = `${node.fullPath}/${src.name}`;
          await executeTagMoveOrRename(
            src.fullPath,
            newFullPath,
            `タグ「${src.fullPath}」を「${newFullPath}」へ移動しました`
          );
        });

        // --- ボタン操作イベント ---
        const subAddBtn = item.querySelector('.settings-tag-subadd-btn');
        if (subAddBtn) {
          subAddBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            const existingRow = childrenContainer.querySelector(':scope > .inspector-tree-inline-add');
            if (existingRow) {
              const existingInput = existingRow.querySelector('.inspector-tree-inline-input');
              if (existingInput && !existingInput.value.trim()) {
                existingRow.remove();
                if (!hasChildren) {
                  childrenContainer.classList.add('hidden');
                  state.settingsTagTreeExpandedPaths.delete(node.fullPath);
                }
                return;
              }
              if (existingInput) existingInput.focus();
              return;
            }

            childrenContainer.classList.remove('hidden');
            state.settingsTagTreeExpandedPaths.add(node.fullPath);
            const toggleBtn = item.querySelector('.tree-toggle-btn');
            if (toggleBtn) {
              toggleBtn.classList.remove('collapsed');
              toggleBtn.title = '折りたたむ';
            }

            const closeSubAdd = () => {
              const curRow = childrenContainer.querySelector(':scope > .inspector-tree-inline-add');
              if (curRow) curRow.remove();
              if (!hasChildren) {
                childrenContainer.classList.add('hidden');
                state.settingsTagTreeExpandedPaths.delete(node.fullPath);
              }
            };

            const { inputEl: subInput } = appendInlineChildCreator(
              childrenContainer,
              node.fullPath,
              node.name,
              indent + 1,
              { onCancel: closeSubAdd }
            );
            if (subInput) setTimeout(() => subInput.focus(), 30);
          });
        }

        const pinBtn = item.querySelector('.settings-tag-pin-btn');
        if (pinBtn) {
          pinBtn.addEventListener('click', async (e) => {
            e.stopPropagation();
            try {
              const res = await fetch('/api/tags-meta', {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  tag: node.fullPath,
                  tag_key: node.tag_key || null,
                  is_pinned: !Boolean(node.is_pinned),
                }),
              });
              const data = await res.json();
              if (!res.ok) throw new Error(data.detail || 'ピン留め設定の更新に失敗しました');
              await syncAfterTagMutation(data);
              if (typeof showToast === 'function') {
                showToast(
                  !node.is_pinned
                    ? `「${node.name}」をクイックタグにピン留めしました`
                    : `「${node.name}」のピン留めを解除しました`,
                  'info',
                  2000
                );
              }
            } catch (err) {
              if (typeof showToast === 'function') showToast(`エラー: ${err.message}`, 'error');
            }
          });
        }

        const shortBtn = item.querySelector('.settings-tag-short-btn');
        if (shortBtn) {
          shortBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            if (item.querySelector('.tag-short-input')) return;
            const leftDiv = item.querySelector('.inspector-tree-item-left');
            if (!leftDiv) return;
            const oldShort = (node.short_name || '').trim();
            const input = document.createElement('input');
            input.type = 'text';
            input.className = 'tag-rename-input inspector-tag-rename-input tag-short-input';
            input.placeholder = 'スマホ略称 (空で解除)';
            input.value = oldShort;
            input.style.maxWidth = '130px';
            leftDiv.appendChild(input);
            input.focus();
            input.select();

            let done = false;
            const commitShort = async () => {
              if (done) return;
              done = true;
              const nextShort = input.value.trim();
              input.remove();
              if (nextShort === oldShort) return;
              try {
                const res = await fetch('/api/tags-meta', {
                  method: 'PUT',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({
                    tag: node.fullPath,
                    tag_key: node.tag_key || null,
                    short_name: nextShort,
                  }),
                });
                const data = await res.json();
                if (!res.ok) throw new Error(data.detail || '略称の保存に失敗しました');
                await syncAfterTagMutation(data);
                if (typeof showToast === 'function') {
                  showToast(
                    nextShort
                      ? `「${node.name}」の略称を「${nextShort}」に設定しました`
                      : `「${node.name}」の略称を解除しました`,
                    'success',
                    2200
                  );
                }
              } catch (err) {
                if (typeof showToast === 'function') showToast(`エラー: ${err.message}`, 'error');
              }
            };
            input.addEventListener('keydown', (ke) => {
              ke.stopPropagation();
              if (ke.key === 'Enter') {
                ke.preventDefault();
                commitShort();
              } else if (ke.key === 'Escape') {
                done = true;
                input.remove();
              }
            });
            input.addEventListener('blur', () => setTimeout(commitShort, 100));
            input.addEventListener('click', (ce) => ce.stopPropagation());
          });
        }

        const renameBtn = item.querySelector('.settings-tag-rename-btn');
        if (renameBtn) {
          renameBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            startSettingsInlineRename(item, node);
          });
        }

        const deleteBtn = item.querySelector('.settings-tag-delete-btn');
        if (deleteBtn) {
          deleteBtn.addEventListener('click', async (e) => {
            e.stopPropagation();
            const confirmed = typeof showDeleteTagModal === 'function'
              ? await showDeleteTagModal(node.fullPath, countVal)
              : confirm(`タグ「${node.fullPath}」（およびその子階層タグ）をすべての写真から完全に削除しますか？`);
            if (!confirmed) return;
            try {
              const res = await fetch(`/api/tags/${encodeURIComponent(node.fullPath)}`, {
                method: 'DELETE',
              });
              const data = await res.json();
              if (!res.ok) {
                throw new Error(data.detail || 'タグ削除に失敗しました');
              }
              if (state.tagFilters) {
                for (const key of Array.from(state.tagFilters.keys())) {
                  if (key === node.fullPath || key.startsWith(node.fullPath + '/')) {
                    state.tagFilters.delete(key);
                  }
                }
              }
              state.settingsTagTreeExpandedPaths.delete(node.fullPath);
              replaceTagPrefixInLocalPhotos(node.fullPath, null);
              await syncAfterTagMutation(data);
              if (typeof showToast === 'function') {
                showToast(`タグ「${node.fullPath}」をライブラリ全体から削除しました`, 'info', 2500);
              }
            } catch (err) {
              if (typeof showToast === 'function') {
                showToast(`削除エラー: ${err.message}`, 'error');
              }
            }
          });
        }

        // 行クリックで展開・折りたたみ
        if (hasChildren) {
          item.addEventListener('click', (e) => {
            if (e.target.closest('.inspector-tree-item-actions') || e.target.closest('.tag-rename-input')) return;
            e.stopPropagation();
            const toggleBtn = item.querySelector('.tree-toggle-btn');
            const nowCollapsed = toggleBtn ? toggleBtn.classList.toggle('collapsed') : false;
            if (nowCollapsed) {
              state.settingsTagTreeExpandedPaths.delete(node.fullPath);
            } else {
              state.settingsTagTreeExpandedPaths.add(node.fullPath);
            }
            childrenContainer.classList.toggle('hidden', nowCollapsed);
            if (toggleBtn) {
              toggleBtn.title = nowCollapsed ? '展開する' : '折りたたむ';
            }
          });
        }

        targetEl.appendChild(nodeWrapper);
      });
    }

    appendEditorTreeNodes(treeRoot, container, 0);
  }
  window.renderSettingsTagTreeEditor = renderSettingsTagTreeEditor;

  // ルート階層へのドロップゾーン
  const rootDropZone = elements.settingsTagRootDropZone || document.getElementById('settingsTagRootDropZone');
  if (rootDropZone && !rootDropZone.dataset.bound) {
    rootDropZone.dataset.bound = 'true';
    rootDropZone.addEventListener('dragover', (e) => {
      const src = draggedTagNode || window._draggingTagNode;
      if (!src || !src.fullPath.includes('/')) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
      rootDropZone.classList.add('drag-over');
    });
    rootDropZone.addEventListener('dragleave', () => {
      rootDropZone.classList.remove('drag-over');
    });
    rootDropZone.addEventListener('drop', async (e) => {
      e.preventDefault();
      rootDropZone.classList.remove('drag-over', 'drop-eligible');
      let src = draggedTagNode || window._draggingTagNode;
      if (!src && e.dataTransfer) {
        const dtPath = e.dataTransfer.getData('text/plain');
        if (dtPath) {
          const parts = dtPath.split('/');
          src = { fullPath: dtPath, name: parts[parts.length - 1] };
        }
      }
      if (!src || !src.fullPath.includes('/')) return;
      draggedTagNode = null;
      window._draggingTagNode = null;
      const newFullPath = src.name;
      await executeTagMoveOrRename(
        src.fullPath,
        newFullPath,
        `タグ「${src.fullPath}」を最上位ルート「${newFullPath}」へ独立移動しました`
      );
    });
  }

  // 全展開 / 全折りたたみボタン
  const expandAllBtn = elements.settingsTagExpandAllBtn || document.getElementById('settingsTagExpandAllBtn');
  if (expandAllBtn && !expandAllBtn.dataset.bound) {
    expandAllBtn.dataset.bound = 'true';
    expandAllBtn.addEventListener('click', () => {
      if (!state.settingsTagTreeExpandedPaths) state.settingsTagTreeExpandedPaths = new Set();
      (state.availableTags || []).forEach(t => {
        const tagStr = t.tag || t.name || '';
        const parts = tagStr.split('/');
        if (parts.length > 1) {
          let cur = '';
          for (let i = 0; i < parts.length - 1; i++) {
            cur = cur ? `${cur}/${parts[i]}` : parts[i];
            state.settingsTagTreeExpandedPaths.add(cur);
          }
        }
      });
      renderSettingsTagTreeEditor();
    });
  }

  const collapseAllBtn = elements.settingsTagCollapseAllBtn || document.getElementById('settingsTagCollapseAllBtn');
  if (collapseAllBtn && !collapseAllBtn.dataset.bound) {
    collapseAllBtn.dataset.bound = 'true';
    collapseAllBtn.addEventListener('click', () => {
      if (state.settingsTagTreeExpandedPaths) state.settingsTagTreeExpandedPaths.clear();
      renderSettingsTagTreeEditor();
    });
  }

  // 下部ルート新規タグ追加フォーム
  const newRootInput = elements.settingsNewRootTagInput || document.getElementById('settingsNewRootTagInput');
  const addRootBtn = elements.settingsAddRootTagBtn || document.getElementById('settingsAddRootTagBtn');
  if (newRootInput && addRootBtn && !addRootBtn.dataset.bound) {
    addRootBtn.dataset.bound = 'true';
    const submitNewRoot = async () => {
      const val = (newRootInput.value || '').replace(/^\/+|\/+$/g, '').trim();
      if (!val) return;
      newRootInput.value = '';
      await executeCreateNewTag(val);
    };
    addRootBtn.addEventListener('click', submitNewRoot);
    newRootInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        submitNewRoot();
      }
    });
  }

  const switchSettingsTab = (tabName) => {
    const targetTab = tabName || 'appearance';
    const navButtons = modal.querySelectorAll('.settings-vtab-btn[data-settings-tab]');
    const panes = modal.querySelectorAll('.settings-vtab-pane[data-settings-pane]');
    navButtons.forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.settingsTab === targetTab);
    });
    panes.forEach((pane) => {
      pane.classList.toggle('active', pane.dataset.settingsPane === targetTab);
    });
    if (targetTab === 'folders' && typeof fetchManagedVolumes === 'function') {
      fetchManagedVolumes();
    } else if (targetTab === 'tags') {
      renderSettingsTagTreeEditor();
      if (typeof fetchTags === 'function') {
        fetchTags();
      }
    } else if (targetTab === 'database') {
      loadStats();
    } else if (targetTab === 'security' && typeof window.refreshSecuritySettingsUI === 'function') {
      window.refreshSecuritySettingsUI();
    }
  };
  window.switchSettingsTab = switchSettingsTab;

  const vtabNav = document.getElementById('settingsVtabNav');
  if (vtabNav && !vtabNav.dataset.bound) {
    vtabNav.dataset.bound = 'true';
    vtabNav.addEventListener('click', (e) => {
      const btn = e.target.closest('.settings-vtab-btn[data-settings-tab]');
      if (!btn) return;
      switchSettingsTab(btn.dataset.settingsTab);
    });
  }

  const openModal = (initialTab) => {
    const activeTab = (typeof initialTab === 'string' && initialTab)
      ? initialTab
      : (modal.querySelector('.settings-vtab-btn.active')?.dataset.settingsTab || 'appearance');
    const themeSelect = document.getElementById('settingThemeSelect');
    if (themeSelect) {
      themeSelect.value = document.documentElement.getAttribute('data-scheme') || localStorage.getItem('pm_theme_scheme') || 'tetheract-d';
    }
    const tbPosSelect = elements.settingToolbarPositionSelect || document.getElementById('settingToolbarPositionSelect');
    if (tbPosSelect) {
      tbPosSelect.value = document.documentElement.getAttribute('data-toolbar-pos') || localStorage.getItem('pm_toolbar_position') || 'bottom';
    }
    const treeStyleSelect = elements.settingSidebarTreeStyleSelect || document.getElementById('settingSidebarTreeStyleSelect');
    if (treeStyleSelect) {
      treeStyleSelect.value = document.documentElement.getAttribute('data-tree-style') || localStorage.getItem('pm_sidebar_tree_style') || 'boxed';
    }
    const winSelect = elements.settingStartupWindowModeSelect || document.getElementById('settingStartupWindowModeSelect');
    if (winSelect) {
      winSelect.value = localStorage.getItem('pm_startup_window_mode') || 'maximized';
      fetch('/api/window/settings')
        .then(r => (r.ok ? r.json() : null))
        .then(d => {
          if (d && d.startup_mode) {
            winSelect.value = d.startup_mode;
            localStorage.setItem('pm_startup_window_mode', d.startup_mode);
          }
        })
        .catch(() => {});
    }
    const sortSelect = elements.settingTagSortModeSelect || document.getElementById('settingTagSortModeSelect');
    if (sortSelect) {
      sortSelect.value = (state.tagSortMode && state.tagSortMode !== 'count_desc')
        ? state.tagSortMode
        : 'natural';
    }
    modal.style.display = 'flex';
    switchSettingsTab(activeTab);
  };
  window.openSettingsModal = openModal;

  const closeModal = () => {
    modal.style.display = 'none';
  };

  const tbPosSelectEl = elements.settingToolbarPositionSelect || document.getElementById('settingToolbarPositionSelect');
  if (tbPosSelectEl && !tbPosSelectEl.dataset.bound) {
    tbPosSelectEl.dataset.bound = 'true';
    tbPosSelectEl.value = document.documentElement.getAttribute('data-toolbar-pos') || localStorage.getItem('pm_toolbar_position') || 'bottom';
    tbPosSelectEl.addEventListener('change', () => {
      const pos = tbPosSelectEl.value || 'bottom';
      if (typeof window.applyToolbarPosition === 'function') {
        window.applyToolbarPosition(pos);
      } else {
        document.documentElement.setAttribute('data-toolbar-pos', pos === 'top' ? 'top' : 'bottom');
        localStorage.setItem('pm_toolbar_position', pos === 'top' ? 'top' : 'bottom');
      }
      if (typeof showToast === 'function') {
        showToast(
          pos === 'top'
            ? 'ツールバーを上部（ヘッダー）に配置しました'
            : 'ツールバーを下部（フッター）に配置しました',
          'success',
          2000
        );
      }
    });
  }

  const treeStyleSelectEl = elements.settingSidebarTreeStyleSelect || document.getElementById('settingSidebarTreeStyleSelect');
  if (treeStyleSelectEl && !treeStyleSelectEl.dataset.bound) {
    treeStyleSelectEl.dataset.bound = 'true';
    treeStyleSelectEl.value = document.documentElement.getAttribute('data-tree-style') || localStorage.getItem('pm_sidebar_tree_style') || 'boxed';
    treeStyleSelectEl.addEventListener('change', () => {
      const nextStyle = treeStyleSelectEl.value === 'flat' ? 'flat' : 'boxed';
      if (typeof window.applySidebarTreeStyle === 'function') {
        window.applySidebarTreeStyle(nextStyle);
      } else {
        document.documentElement.setAttribute('data-tree-style', nextStyle);
        localStorage.setItem('pm_sidebar_tree_style', nextStyle);
      }
      if (typeof showToast === 'function') {
        showToast(
          nextStyle === 'boxed'
            ? '左ペインを「ボックス枠（NeXTSTEP風カード）」に統一しました'
            : '左ペインを「フラット（シンプル行）」に統一しました',
          'success',
          2000
        );
      }
    });
  }

  const winSelectEl = elements.settingStartupWindowModeSelect || document.getElementById('settingStartupWindowModeSelect');
  if (winSelectEl && !winSelectEl.dataset.bound) {
    winSelectEl.dataset.bound = 'true';
    winSelectEl.value = localStorage.getItem('pm_startup_window_mode') || 'maximized';
    winSelectEl.addEventListener('change', async () => {
      const winMode = winSelectEl.value || 'maximized';
      localStorage.setItem('pm_startup_window_mode', winMode);
      if (typeof window.applyClientWindowMode === 'function') {
        window.applyClientWindowMode(winMode, true);
      }
      try {
        await fetch('/api/window/settings', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ startup_mode: winMode, apply_now: true }),
        });
        if (typeof showToast === 'function') {
          showToast('起動時のウィンドウサイズを保存・反映しました', 'success', 2200);
        }
      } catch (err) {
        if (typeof showToast === 'function') {
          showToast(`ウィンドウ設定エラー: ${err.message}`, 'error');
        }
      }
    });
  }

  const sortSelectEl = elements.settingTagSortModeSelect || document.getElementById('settingTagSortModeSelect');
  if (sortSelectEl && !sortSelectEl.dataset.bound) {
    sortSelectEl.dataset.bound = 'true';
    sortSelectEl.value = (state.tagSortMode && state.tagSortMode !== 'count_desc')
      ? state.tagSortMode
      : 'lexical';
    sortSelectEl.addEventListener('change', () => {
      const mode = sortSelectEl.value || 'natural';
      state.tagSortMode = mode;
      localStorage.setItem('pm_tag_sort_mode', mode);
      localStorage.setItem('pm_tag_sort_mode_v2', mode);
      state.tagSortByCount = false;
      localStorage.setItem('pm_tag_sort_by_count_v2', 'false');
      if (typeof renderTagList === 'function') {
        renderTagList();
      }
      renderSettingsTagTreeEditor();
      if (state.selectedPhotoIds && state.selectedPhotoIds.size > 1 && typeof showBatchInspector === 'function') {
        showBatchInspector();
      } else if (state.activeInspectorPhotoId && typeof showSingleInspector === 'function') {
        const p = state.photos.find(x => x.id === state.activeInspectorPhotoId);
        if (p) showSingleInspector(p);
      }
      if (typeof showToast === 'function') {
        showToast('タグツリーの名前順ルールを保存・反映しました', 'success', 2200);
      }
    });
  }

  openBtn.addEventListener('click', () => openModal());
  const headerLogoBtn = document.getElementById('headerAppLogo');
  if (headerLogoBtn && !headerLogoBtn.dataset.settingsBound) {
    headerLogoBtn.dataset.settingsBound = 'true';
    headerLogoBtn.addEventListener('click', () => openModal());
    headerLogoBtn.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        openModal();
      }
    });
  }
  if (closeBtn) closeBtn.addEventListener('click', closeModal);
  if (footerCloseBtn) footerCloseBtn.addEventListener('click', closeModal);
  modal.addEventListener('click', (e) => {
    if (e.target === modal) closeModal();
  });

  // 連写誤統合の分離修復・スタック再構築ボタン
  if (elements.dbMaintRepairBurstsBtn) {
    elements.dbMaintRepairBurstsBtn.addEventListener('click', async () => {
      const ok = await showConfirmModal({
        title: '連写・同一サイズ誤統合の修復',
        message: '同一秒・同一ファイルサイズにより誤統合された連写別コマをバイナリ照合で分離・復元し、連写スタックを再構築します。処理前にDBを自動バックアップします。実行しますか？',
        confirmText: '修復を実行',
        cancelText: 'キャンセル',
      });
      if (!ok) return;
      elements.dbMaintRepairBurstsBtn.disabled = true;
      const originalText = elements.dbMaintRepairBurstsBtn.textContent;
      elements.dbMaintRepairBurstsBtn.textContent = '修復中...';
      try {
        const res = await fetch('/api/database/repair-bursts', { method: 'POST' });
        const data = await res.json();
        if (!res.ok) throw new Error(data.detail || '誤統合の修復に失敗しました');
        const r = data.result || {};
        const restored = Number(r.restored_photos || 0);
        const seqFound = Number(r.burst_seq_found || 0);
        const stacks = Number(r.stacks_rebuilt || 0);
        const bkNote = r.backup_filename ? `（事前バックアップ: ${r.backup_filename}）` : '';
        showToast(
          `修復完了: 分離復元 ${restored} 枚 / 連写番号補完 ${seqFound} 枚 / スタック再構築 ${stacks} 組${bkNote}`,
          'success'
        );
        await loadStats();
        if (typeof refreshFolderTree === 'function') {
          await refreshFolderTree(true);
        }
        if (typeof window.loadPhotos === 'function') {
          await window.loadPhotos();
        }
      } catch (err) {
        showToast(`修復エラー: ${err.message}`, 'error');
      } finally {
        elements.dbMaintRepairBurstsBtn.disabled = false;
        elements.dbMaintRepairBurstsBtn.textContent = originalText;
      }
    });
  }

  // 最適化（VACUUM）ボタン
  if (elements.dbMaintVacuumBtn) {
    elements.dbMaintVacuumBtn.addEventListener('click', async () => {
      elements.dbMaintVacuumBtn.disabled = true;
      const originalText = elements.dbMaintVacuumBtn.textContent;
      elements.dbMaintVacuumBtn.textContent = '最適化中...';
      try {
        const res = await fetch('/api/database/vacuum', { method: 'POST' });
        const data = await res.json();
        if (!res.ok) throw new Error(data.detail || '最適化に失敗しました');
        showToast('データベースの最適化（VACUUM）が完了しました', 'success');
        await loadStats();
      } catch (err) {
        showToast(`最適化エラー: ${err.message}`, 'error');
      } finally {
        elements.dbMaintVacuumBtn.disabled = false;
        elements.dbMaintVacuumBtn.textContent = originalText;
      }
    });
  }

  // バックアップ作成ボタン
  if (elements.dbMaintBackupBtn) {
    elements.dbMaintBackupBtn.addEventListener('click', async () => {
      elements.dbMaintBackupBtn.disabled = true;
      const originalText = elements.dbMaintBackupBtn.textContent;
      elements.dbMaintBackupBtn.textContent = '作成中...';
      try {
        const res = await fetch('/api/database/backup', { method: 'POST' });
        const data = await res.json();
        if (!res.ok) throw new Error(data.detail || 'バックアップ作成に失敗しました');
        const bInfo = data.result || data;
        const fname = bInfo.filename || data.filename || '';
        const sizeFmt = bInfo.size_formatted || data.size_formatted || '';
        const sizeNote = sizeFmt ? ` (${sizeFmt})` : '';
        showToast(`バックアップを作成しました: ${fname}${sizeNote}`, 'success');
        await loadStats();
      } catch (err) {
        showToast(`バックアップエラー: ${err.message}`, 'error');
      } finally {
        elements.dbMaintBackupBtn.disabled = false;
        elements.dbMaintBackupBtn.textContent = originalText;
      }
    });
  }

  // バックアップフォルダを開くボタン
  if (elements.dbMaintOpenBackupDirBtn) {
    elements.dbMaintOpenBackupDirBtn.addEventListener('click', async () => {
      try {
        const res = await fetch('/api/database/open-backup-dir', { method: 'POST' });
        if (!res.ok) {
          const data = await res.json();
          throw new Error(data.detail || 'バックアップフォルダを開けませんでした');
        }
      } catch (err) {
        showToast(`エラー: ${err.message}`, 'error');
      }
    });
  }
}

function _ftCheckInitialScan() {
  fetch('/api/scan/status')
    .then(r => r.ok ? r.json() : null)
    .then(s => {
      if (s && s.is_scanning) {
        _ftStartScanPolling();
      }
    })
    .catch(() => {});
}

// DOMContentLoaded 時に初期化
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', () => {
    _ftInitAutoAiToggle();
    _ftInitPathInput();
    _ftInitDbMaintenanceModal();
    _ftCheckInitialScan();
  });
} else {
  _ftInitAutoAiToggle();
  _ftInitPathInput();
  _ftInitDbMaintenanceModal();
  _ftCheckInitialScan();
}

window._ftCascadeApi = {
  fetchChildren: _ftFetchChildren,
  makeChildNode: _ftChildNode,
  handleClick: _ftHandleClick,
  handleContextMenu: _ftHandleContextMenu,
  filterState: _ftFilterState,
  formatCount: _ftFormatCount,
};
