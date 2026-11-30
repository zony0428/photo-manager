/**
 * Photo Manager - 右ペイン（インスペクター / 詳細・一括編集） (Inspector)
 * 単一写真EXIF表示、露出タグ、地図・MiniMap、GPS候補照合モーダル、
 * 一括選択時のタグ編集・評価操作を管理する。
 */

function toggleInspector(forcedState) {
  state.isInspectorOpen = (forcedState !== undefined) ? forcedState : !state.isInspectorOpen;
  elements.inspectorPane.style.display = state.isInspectorOpen ? 'flex' : 'none';
  elements.toggleInspectorBtn.classList.toggle('active', state.isInspectorOpen);
  document.body.classList.toggle('inspector-collapsed', !state.isInspectorOpen);
  localStorage.setItem('pm_inspector_open', state.isInspectorOpen ? 'true' : 'false');

  if (state.isInspectorOpen) {
    updateInspectorView();
  }
}

/**
 * 右ペインの表示内容を現在の選択状態に合わせて更新
 */
function updateInspectorView() {
  if (!state.isInspectorOpen) return;

  const count = state.selectedPhotoIds.size;
  if (count > 1) {
    showBatchInspector();
  } else if (count === 1) {
    const selectedId = Array.from(state.selectedPhotoIds)[0];
    let photo = null;
    if (state.activeInspectorPhotoId && state.activeInspectorPhotoId !== selectedId) {
      const parentPhoto = typeof getPhotoById === 'function' ? getPhotoById(selectedId) : state.photos.find(p => p.id === selectedId);
      if (parentPhoto && Array.isArray(parentPhoto.stack_photos)) {
        photo = parentPhoto.stack_photos.find(sp => sp.id === state.activeInspectorPhotoId) || null;
      }
    }
    if (!photo) {
      photo = typeof findPhotoByIdAnywhere === 'function'
        ? findPhotoByIdAnywhere(selectedId)
        : (typeof getPhotoById === 'function' ? getPhotoById(selectedId) : state.photos.find(p => p.id === selectedId));
    }
    if (photo) {
      state.activeInspectorPhotoId = photo.id;
      showSingleInspector(photo);
    }
  } else {
    // 選択なし時: 直前のアクティブ写真（スタック内サブ写真含む）、または最初の写真を表示
    let photo = typeof findPhotoByIdAnywhere === 'function'
      ? findPhotoByIdAnywhere(state.activeInspectorPhotoId)
      : (typeof getPhotoById === 'function' ? getPhotoById(state.activeInspectorPhotoId) : state.photos.find(p => p.id === state.activeInspectorPhotoId));
    if (!photo && state.photos.length > 0) {
      photo = state.photos[0];
      state.activeInspectorPhotoId = photo.id;
    }
    if (photo) {
      showSingleInspector(photo);
    }
  }
}

// 別名エイリアス（外部モジュールからの呼び出し互換）
window.updateInspector = updateInspectorView;

/**
 * ボリューム・メディア（SDカード / 外部ドライブ）の表示用情報を整形するヘルパー
 */
function formatInspectorVolumeInfo(item) {
  if (!item || item.is_unlinked) return null;
  const serial = String(item.volume_serial || '').trim();
  const shortSerial = serial.length === 8 ? `${serial.slice(0, 4)}-${serial.slice(4)}` : serial;
  const customName = String(item.volume_custom_name || '').trim();
  const volLabel = String(item.volume_label || '').trim();
  const drive = String(item.volume_drive || '').trim();
  if (!serial && !customName && !volLabel && !drive) return null;

  const isOffline = Boolean(item.is_offline);
  const statusIcon = isOffline ? '○' : '●';
  let mainName = '';
  if (customName && volLabel && customName !== volLabel) {
    mainName = `${customName} (${volLabel})`;
  } else if (customName) {
    mainName = customName;
  } else if (volLabel) {
    mainName = volLabel;
  } else if (serial) {
    mainName = `メディア [ID:${shortSerial}]`;
  } else {
    mainName = 'ラベルなし';
  }

  const idBadge = (serial && (customName || volLabel)) ? ` [ID:${shortSerial}]` : '';
  const driveSuffix = drive ? ` (${drive})` : '';
  const fullText = `${statusIcon} ${mainName}${idBadge}${driveSuffix}`;

  let pillLabel = '';
  if (customName) {
    pillLabel = `${statusIcon} ${customName}${drive ? ` (${drive})` : ''}`;
  } else if (volLabel) {
    pillLabel = `${statusIcon} ${volLabel}${drive ? ` (${drive})` : ''}`;
  } else if (serial) {
    pillLabel = `${statusIcon} ${drive ? `${drive} ` : ''}ID:${shortSerial}`;
  } else {
    pillLabel = `${statusIcon} ${drive}`;
  }

  const filterTitle = `${isOffline ? '[未接続] ' : ''}${customName || volLabel || `メディア [ID:${shortSerial}]`}${driveSuffix}`;
  const tooltipParts = [
    `状態: ${isOffline ? '未接続 (キャッシュ表示)' : '接続中'}`,
    customName ? `識別名: ${customName}` : '',
    volLabel ? `OSボリュームラベル: ${volLabel}` : 'OSボリュームラベル: なし',
    serial ? `ボリュームシリアル(VSN): ${shortSerial} (${serial})` : '',
    drive ? `ドライブレター: ${drive}` : '',
  ].filter(Boolean);

  return {
    serial,
    shortSerial,
    customName,
    volLabel,
    drive,
    isOffline,
    statusIcon,
    mainName,
    idBadge,
    driveSuffix,
    fullText,
    pillLabel,
    filterTitle,
    tooltip: tooltipParts.join('\n'),
  };
}

/**
 * ファーストビュー常時表示EXIFサマリ（#inspectorQuickExif）を更新する
 * 1行目: 撮影日時 ＆ 解像度
 * 2行目: カメラ機種名・レンズ名（1行省略表示、ホバー時に全文ツールチップ）
 * 3行目: 露出諸元ピルバッジ群（焦点距離 / F値 / シャッター速度 / ISO感度）
 */
function updateQuickExifSummary(photo) {
  try {
    const container = elements.inspectorQuickExif || document.getElementById('inspectorQuickExif');
    if (!container || !photo) return;

    const dateEl = elements.quickExifDate || document.getElementById('quickExifDate');
    const resEl = elements.quickExifRes || document.getElementById('quickExifRes');
    const gearEl = elements.quickExifGear || document.getElementById('quickExifGear');
    const pillsEl = elements.quickExifPills || document.getElementById('quickExifPills');

    // 1行目: 撮影日時 ＆ 解像度
    if (dateEl) {
      dateEl.textContent = photo.date_taken ? String(photo.date_taken).replace('T', ' ') : '撮影日時不明';
    }
  if (resEl) {
    resEl.textContent = (photo.width && photo.height) ? `${photo.width}×${photo.height}` : '';
  }

  // 2行目: カメラ機種名・レンズ名
  if (gearEl) {
    const make = (photo.camera_make || '').trim();
    const model = (photo.camera_model || '').trim();
    let camText = '';
    if (make && model) {
      camText = model.toLowerCase().startsWith(make.toLowerCase()) ? model : `${make} ${model}`;
    } else {
      camText = model || make;
    }
    const lensText = (photo.lens_model || '').trim();
    const gearParts = [camText, lensText].filter(Boolean);
    const fullGear = gearParts.length > 0 ? gearParts.join(' · ') : '機材情報なし';
    gearEl.textContent = fullGear;
    gearEl.title = fullGear;
  }

  // 3行目: 露出諸元ピルバッジ群（50mm / f/2.8 / 1/500s / ISO 100）
  if (pillsEl) {
    const pills = [];
    if (photo.focal_length != null && photo.focal_length !== '') {
      const flNum = Number(photo.focal_length);
      const flStr = Number.isFinite(flNum) ? `${Math.round(flNum * 10) / 10}mm` : `${photo.focal_length}mm`;
      const fl35Title = photo.focal_length_35mm
        ? `焦点距離 ${flStr} (35mm判換算 ${photo.focal_length_35mm}mm)`
        : `焦点距離 ${flStr}`;
      pills.push(`<span class="quick-exif-pill" title="${escapeHtml(fl35Title)}">${escapeHtml(flStr)}</span>`);
    }
    if (photo.f_number != null && photo.f_number !== '') {
      pills.push(`<span class="quick-exif-pill" title="絞り値 (F値)">f/${escapeHtml(String(photo.f_number))}</span>`);
    }
    if (photo.shutter_speed) {
      const ssRaw = String(photo.shutter_speed).trim();
      const ssStr = ssRaw.endsWith('s') ? ssRaw : `${ssRaw}s`;
      pills.push(`<span class="quick-exif-pill" title="シャッター速度">${escapeHtml(ssStr)}</span>`);
    }
    if (photo.iso != null && photo.iso !== '') {
      pills.push(`<span class="quick-exif-pill" title="ISO感度">ISO ${escapeHtml(String(photo.iso))}</span>`);
    }
    if (photo.exposure_bias !== undefined && photo.exposure_bias !== null && Math.abs(photo.exposure_bias) > 0.001) {
      const sign = photo.exposure_bias > 0 ? '+' : '';
      const biasVal = Math.round(photo.exposure_bias * 10) / 10;
      pills.push(`<span class="quick-exif-pill" title="露出補正">${sign}${biasVal}EV</span>`);
    }
    const mediaInfo = formatInspectorVolumeInfo(photo);
    if (mediaInfo && (mediaInfo.serial || mediaInfo.customName || mediaInfo.volLabel)) {
      const pillTitle = `${mediaInfo.tooltip}\n左クリック: このメディアの写真のみ表示 ｜ 右クリック: メディアの識別名を設定`;
      pills.push(`<span class="quick-exif-pill quick-exif-media-pill" data-volume-serial="${escapeHtml(mediaInfo.serial)}" style="cursor:pointer; border-color:var(--accent-primary, #e14d2a);" title="${escapeHtml(pillTitle)}">${escapeHtml(mediaInfo.pillLabel)}</span>`);
    }
    pillsEl.innerHTML = pills.join('');
    const mediaPillEl = pillsEl.querySelector('.quick-exif-media-pill');
    if (mediaPillEl && mediaInfo) {
      mediaPillEl.addEventListener('click', (e) => {
        e.stopPropagation();
        if (mediaInfo.serial && typeof setFilter === 'function') {
          setFilter('folder', '', mediaInfo.filterTitle, {
            volumeSerial: mediaInfo.serial,
            serialMode: 'match',
            isOffline: mediaInfo.isOffline,
          });
        }
      });
      mediaPillEl.addEventListener('contextmenu', async (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (mediaInfo.serial && typeof window.promptRenameVolume === 'function') {
          await window.promptRenameVolume(mediaInfo.serial, mediaInfo.customName, mediaInfo.volLabel, mediaInfo.drive);
        }
      });
    }
    pillsEl.style.display = pills.length > 0 ? 'flex' : 'none';
  }
  } catch (err) {
    console.warn('[WARN] updateQuickExifSummary error:', err);
  }
}

/**
 * グリッド上の写真カードの評価表示（アイコン・棄スタイル・評価バー）をDOMレベルで即時部分更新
 */
function updateCardRatingDirectly(photoId, rating) {
  const card = document.querySelector(`.photo-card[data-photo-id="${photoId}"]`);
  if (!card) return;

  // 1. 棄（-1）のときはカードを薄暗く
  card.classList.toggle('is-discarded', rating === -1);

  // 2. 評価アイコンの更新
  const overlay = card.querySelector('.card-rating-overlay');
  if (overlay) {
    if (rating === 2) {
      overlay.innerHTML = '<span class="card-rating-icon rating-excellent">優</span>';
    } else if (rating === 1) {
      overlay.innerHTML = '<span class="card-rating-icon rating-good">良</span>';
    } else if (rating === -1) {
      overlay.innerHTML = '<span class="card-rating-icon rating-discard">棄</span>';
    } else {
      overlay.innerHTML = '';
    }
  }

  // 3. ホバー評価バーの active クラス更新
  card.querySelectorAll('.card-rating-bar-btn').forEach(btn => {
    const bVal = parseInt(btn.dataset.rating, 10);
    btn.classList.toggle('active', bVal === rating);
  });
}

let _inspectorCurrentPhoto = null;
const _inspectorDirtyTabs = new Set();
let _inspectorQuickTreeDebounceTimer = null;
let _inspectorMapTimer = null;

/**
 * インスペクタのタブ切替 ('tags' | 'exif' | 'map')
 * 非表示中に dirty となっていたタブは表示された瞬間に遅延描画を実行する
 */
function switchInspectorTab(tabName, options = {}) {
  if (!['tags', 'exif', 'map'].includes(tabName)) {
    tabName = 'tags';
  }
  state.inspectorActiveTab = tabName;
  localStorage.setItem('pm_inspector_tab', tabName);

  // タブボタンのアクティブ更新
  document.querySelectorAll('.inspector-tab-btn').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.tab === tabName);
  });

  // タブペインの表示切り替え
  const paneTags = document.getElementById('inspectorTabPaneTags');
  const paneExif = document.getElementById('inspectorTabPaneExif');
  const paneMap = document.getElementById('inspectorTabPaneMap');

  if (paneTags) paneTags.style.display = (tabName === 'tags') ? 'flex' : 'none';
  if (paneExif) paneExif.style.display = (tabName === 'exif') ? 'flex' : 'none';
  if (paneMap) paneMap.style.display = (tabName === 'map') ? 'flex' : 'none';

  // 単一表示中で該当タブが dirty ならここで遅延描画を実行
  const isImmediate = options.immediate !== false;
  if (_inspectorDirtyTabs.has(tabName) && _inspectorCurrentPhoto && (!state.selectedPhotoIds || state.selectedPhotoIds.size <= 1)) {
    _flushInspectorTabIfDirty(tabName, { immediateTree: isImmediate });
  } else if (tabName === 'map' && state._inspectorMap) {
    if (_inspectorMapTimer) clearTimeout(_inspectorMapTimer);
    _inspectorMapTimer = setTimeout(() => {
      _inspectorMapTimer = null;
      if (state._inspectorMap && state.inspectorActiveTab === 'map') {
        state._inspectorMap.invalidateSize();
      }
    }, 50);
  }
}

/**
 * 写真が格納されているフォルダをOS標準のエクスプローラーで開く
 */
async function openPhotoFolder(photoId, linkId = null) {
  try {
    const hasLinkId = linkId !== null && linkId !== undefined && String(linkId).trim() !== '';
    const url = hasLinkId
      ? `/api/photo/${photoId}/open-folder?link_id=${encodeURIComponent(linkId)}`
      : `/api/photo/${photoId}/open-folder`;
    const res = await fetch(url, { method: 'POST' });
    if (res.ok) {
      if (typeof window.markExternalPhotoOpened === 'function') {
        window.markExternalPhotoOpened(photoId);
      }
      showToast('フォルダを開きました', 'info');
    } else {
      const err = await res.json();
      showToast(err.detail || 'フォルダを開けませんでした', 'warning');
    }
  } catch (err) {
    console.error('フォルダを開く際のエラー:', err);
    showToast('フォルダを開けませんでした', 'error');
  }
}

/**
 * 写真の実ファイルをOSの規定アプリケーションで開く
 */
async function openPhotoFile(photoId) {
  try {
    const res = await fetch(`/api/photo/${photoId}/open-file`, { method: 'POST' });
    if (res.ok) {
      if (typeof window.markExternalPhotoOpened === 'function') {
        window.markExternalPhotoOpened(photoId);
      }
      showToast('規定のアプリで写真を開きました', 'info');
    } else {
      const err = await res.json();
      showToast(err.detail || 'ファイルを開けませんでした', 'warning');
    }
  } catch (err) {
    console.error('ファイルを開く際のエラー:', err);
    showToast('ファイルを開けませんでした', 'error');
  }
}

/**
 * 露出パラメータ（シャッター速度・F値・ISO・露出補正）のタグ要素を生成する
 */
function renderExposureTags(container, photo) {
  if (!container) return false;
  container.innerHTML = '';
  const tags = [];

  // シャッタースピード
  if (photo.shutter_speed) {
    tags.push(`<span class="meta-exposure-tag is-shutter" title="シャッター速度">${escapeHtml(photo.shutter_speed)}</span>`);
  }
  // 絞り（F値）
  if (photo.f_number != null) {
    tags.push(`<span class="meta-exposure-tag is-aperture" title="絞り値 (F値)">ƒ/${escapeHtml(String(photo.f_number))}</span>`);
  }
  // ISO感度
  if (photo.iso != null) {
    tags.push(`<span class="meta-exposure-tag is-iso" title="ISO感度">ISO ${escapeHtml(String(photo.iso))}</span>`);
  }
  // 露出補正
  if (photo.exposure_bias !== undefined && photo.exposure_bias !== null && Math.abs(photo.exposure_bias) > 0.001) {
    const sign = photo.exposure_bias > 0 ? '+' : '';
    tags.push(`<span class="meta-exposure-tag is-bias" title="露出補正">${sign}${photo.exposure_bias.toFixed(2)} EV</span>`);
  }

  if (tags.length > 0) {
    container.innerHTML = tags.join('');
    return true;
  }
  return false;
}

/**
 * 単一写真の詳細・編集モード表示
 */
let _inspectorDetailFetchTimer = null;

function _buildPhotoDetailUrl(photoId) {
  const baseUrl = `/api/photo/${photoId}`;
  if (typeof state !== 'undefined' && state.currentFilter && state.currentFilter.type === 'folder' && state.currentFilter.value) {
    const params = new URLSearchParams();
    params.set('folder', state.currentFilter.value);
    if (state.currentFilter.volumeSerial) {
      params.set('volume_serial', state.currentFilter.volumeSerial);
    }
    return `${baseUrl}?${params.toString()}`;
  }
  return baseUrl;
}

function showSingleInspector(photo) {
  // 複数枚選択中に遅延詳細取得コールバック等が走っても、一括編集ビューを上書きしないよう保護
  if (state.selectedPhotoIds && state.selectedPhotoIds.size > 1) {
    showBatchInspector();
    return;
  }

  // 一覧APIで既に重複なし(duplicate_count <= 1)・XMPなし(has_xmp === false)と判明している場合は
  // 空オブジェクトを即座にセットし、不要な /api/photo/{id} 通信とインスペクタ二重再描画を防止する
  if (photo.duplicates === undefined && photo.duplicate_count !== undefined && Number(photo.duplicate_count) <= 1) {
    photo.duplicates = [];
  }
  if (photo.xmp_info === undefined && photo.has_xmp === false) {
    photo.xmp_info = { has_xmp: false };
  }

  // 重複詳細情報（duplicate_count > 1）またはXMPサイドカー情報（has_xmp === true）が未取得の場合のみ非同期取得
  if ((photo.duplicates === undefined || photo.xmp_info === undefined) && !photo._xmpDetailFetched) {
    const currentId = photo.id;
    if (_inspectorDetailFetchTimer) {
      clearTimeout(_inspectorDetailFetchTimer);
    }
    _inspectorDetailFetchTimer = setTimeout(() => {
      _inspectorDetailFetchTimer = null;
      if (state.activeInspectorPhotoId !== currentId || (state.selectedPhotoIds && state.selectedPhotoIds.size > 1)) return;
      photo._xmpDetailFetched = true;
      fetch(_buildPhotoDetailUrl(currentId))
        .then(res => res.ok ? res.json() : null)
        .then(detail => {
          if (detail && state.activeInspectorPhotoId === currentId && (!state.selectedPhotoIds || state.selectedPhotoIds.size <= 1)) {
            const keepTags = Array.isArray(photo.tags) ? photo.tags : null;
            const keepTagDetails = Array.isArray(photo.tag_details) ? photo.tag_details : null;
            const keepRating = photo.rating;
            Object.assign(photo, detail);
            if (keepTags) {
              photo.tags = keepTags;
              photo.tag_details = keepTagDetails;
            }
            if (keepRating !== undefined) {
              photo.rating = keepRating;
            }
            showSingleInspector(photo);
          }
        })
        .catch(err => console.warn('[WARN] 詳細メタデータ取得失敗:', err));
    }, 180);
  }

  elements.inspectorSingleView.style.display = 'block';
  elements.inspectorBatchView.style.display = 'none';
  if (elements.inspectorFixedPreview) elements.inspectorFixedPreview.style.display = 'block';

  // プレビューサムネイル
  if (elements.inspectorPreviewWrapper) {
    elements.inspectorPreviewWrapper.classList.remove('is-xmp-preview-active');
  }
  elements.inspectorThumb.src = getThumbnailUrl(photo);
  elements.inspectorThumb.style.transform = '';
  if (elements.inspectorThumb.complete && typeof window.refreshInspectorHistogram === 'function') {
    window.refreshInspectorHistogram();
  }

  elements.inspectorPreviewWrapper.onclick = null;
  elements.inspectorPreviewWrapper.ondblclick = () => {
    const idx = state.photos.findIndex(p => p.id === photo.id);
    if (idx >= 0) {
      openLightbox(idx);
    } else if (typeof openLightboxForStackMember === 'function') {
      openLightboxForStackMember(photo, photo);
    }
  };

  // XMPサイドカー検出・ホールドプレビュー・評価/タグ取込バーの表示制御
  const xmpBar = document.getElementById('inspectorXmpBar');
  const xmpBadge = document.getElementById('inspectorXmpBadge');
  const xmpPreviewBtn = document.getElementById('inspectorXmpPreviewBtn');
  const xmpImportBtn = document.getElementById('inspectorXmpImportMetaBtn');
  if (xmpBar) {
    const xmpInfo = photo.xmp_info;
    if (xmpInfo && xmpInfo.has_xmp) {
      xmpBar.style.display = 'flex';
      if (xmpBadge) {
        const xmpName = xmpInfo.xmp_name || '.xmp';
        const hwParts = [];
        if (xmpInfo.hardware) {
          if (xmpInfo.hardware.camera_model) hwParts.push(xmpInfo.hardware.camera_model);
          if (xmpInfo.hardware.lens_model) hwParts.push(xmpInfo.hardware.lens_model);
        }
        xmpBadge.title = hwParts.length > 0
          ? `XMPサイドカー検出: ${xmpName} (${hwParts.join(' / ')})`
          : `XMPサイドカーファイルが検出されました (${xmpName})`;
      }

      // 1) [👁️ XMPプレビュー] ホールドボタン
      const hasXmpAdj = !!(xmpInfo.adjustments && xmpInfo.adjustments.has_adjustments);
      if (xmpPreviewBtn) {
        xmpPreviewBtn.classList.remove('is-pressing');
        xmpPreviewBtn.style.display = hasXmpAdj ? 'inline-flex' : 'none';
        if (hasXmpAdj) {
          const adjSummary = Array.isArray(xmpInfo.adjustments.summary) ? xmpInfo.adjustments.summary : [];
          xmpPreviewBtn.title = adjSummary.length > 0
            ? `押している間だけXMPの調整データを反映します (${adjSummary.join(' / ')})`
            : '押している間だけTetheractの調整をオフにし、XMPの調整データを反映して表示します';

          const xmpThumbUrl = `/api/photo/${photo.id}/xmp-preview?mode=thumb&t=${photo.file_mtime || 0}`;
          const xmpViewUrl = `/api/photo/${photo.id}/xmp-preview?mode=view&t=${photo.file_mtime || 0}`;

          // 押した瞬間にラグなく切り替わるようバックグラウンドでプリロード
          const preloadImg = new Image();
          preloadImg.src = xmpThumbUrl;

          const startXmpPreview = (e) => {
            if (e && e.type === 'mousedown' && e.button !== 0) return;
            if (e && e.type === 'touchstart') e.preventDefault();
            if (xmpPreviewBtn.classList.contains('is-pressing')) return;

            xmpPreviewBtn.classList.add('is-pressing');
            if (elements.inspectorPreviewWrapper) {
              elements.inspectorPreviewWrapper.classList.add('is-xmp-preview-active');
            }

            const prevOnload = elements.inspectorThumb.onload;
            elements.inspectorThumb.onload = () => {
              if (typeof window.refreshInspectorHistogram === 'function') {
                window.refreshInspectorHistogram();
              }
              elements.inspectorThumb.onload = prevOnload;
            };
            elements.inspectorThumb.src = xmpThumbUrl;
            elements.inspectorThumb.style.transform = '';
            if (elements.inspectorThumb.complete && typeof window.refreshInspectorHistogram === 'function') {
              window.refreshInspectorHistogram();
            }

            // ライトボックスが開いており同じ写真を表示中の場合はライトボックス画像も一時切替
            if (elements.lightboxModal && elements.lightboxModal.style.display !== 'none') {
              const lbPhoto = typeof getCurrentLightboxPhoto === 'function' ? getCurrentLightboxPhoto() : null;
              if (lbPhoto && lbPhoto.id === photo.id) {
                const lbImg = elements.lightboxImage || elements.lightboxImg || document.getElementById('lightboxImage');
                if (lbImg) {
                  lbImg.src = xmpViewUrl;
                }
              }
            }
          };

          const stopXmpPreview = () => {
            if (!xmpPreviewBtn.classList.contains('is-pressing')) return;
            xmpPreviewBtn.classList.remove('is-pressing');
            if (elements.inspectorPreviewWrapper) {
              elements.inspectorPreviewWrapper.classList.remove('is-xmp-preview-active');
            }

            const prevOnload = elements.inspectorThumb.onload;
            elements.inspectorThumb.onload = () => {
              if (typeof window.refreshInspectorHistogram === 'function') {
                window.refreshInspectorHistogram();
              }
              elements.inspectorThumb.onload = prevOnload;
            };
            elements.inspectorThumb.src = getThumbnailUrl(photo);
            elements.inspectorThumb.style.transform = '';
            if (elements.inspectorThumb.complete && typeof window.refreshInspectorHistogram === 'function') {
              window.refreshInspectorHistogram();
            }

            // ライトボックスが開いており同じ写真を表示中の場合は元の表示へ復元
            if (elements.lightboxModal && elements.lightboxModal.style.display !== 'none') {
              const lbPhoto = typeof getCurrentLightboxPhoto === 'function' ? getCurrentLightboxPhoto() : null;
              if (lbPhoto && lbPhoto.id === photo.id) {
                const lbImg = elements.lightboxImage || elements.lightboxImg || document.getElementById('lightboxImage');
                if (lbImg) {
                  lbImg.src = getPhotoViewUrl(photo);
                  if (typeof applyLightboxTransform === 'function') {
                    applyLightboxTransform();
                  }
                }
              }
            }
          };

          xmpPreviewBtn.onmousedown = startXmpPreview;
          xmpPreviewBtn.ontouchstart = startXmpPreview;
          xmpPreviewBtn.onmouseup = stopXmpPreview;
          xmpPreviewBtn.onmouseleave = stopXmpPreview;
          xmpPreviewBtn.ontouchend = stopXmpPreview;
          xmpPreviewBtn.ontouchcancel = stopXmpPreview;
          xmpPreviewBtn.onblur = stopXmpPreview;
        } else {
          xmpPreviewBtn.onmousedown = null;
          xmpPreviewBtn.ontouchstart = null;
          xmpPreviewBtn.onmouseup = null;
          xmpPreviewBtn.onmouseleave = null;
          xmpPreviewBtn.ontouchend = null;
          xmpPreviewBtn.ontouchcancel = null;
          xmpPreviewBtn.onblur = null;
        }
      }

      // 2) [📥 評価・タグ取込] ボタン
      const hasXmpRating = !!(xmpInfo.rating && xmpInfo.rating.has_rating);
      const xmpTags = Array.isArray(xmpInfo.tags) ? xmpInfo.tags : [];
      const hasXmpTags = xmpTags.length > 0;
      const hasImportableMeta = hasXmpRating || hasXmpTags;
      if (xmpImportBtn) {
        xmpImportBtn.style.display = hasImportableMeta ? 'inline-flex' : 'none';
        if (hasImportableMeta) {
          const ratingLabelMap = { 2: '優', 1: '良', 0: '可', '-1': '棄' };
          const metaDescParts = [];
          if (hasXmpRating) {
            const rawR = xmpInfo.rating.raw_rating !== undefined ? xmpInfo.rating.raw_rating : '?';
            const pmLabel = ratingLabelMap[String(xmpInfo.rating.pm_rating)] || '可';
            metaDescParts.push(`評価: XMP(${rawR}) → ${pmLabel}`);
          }
          if (hasXmpTags) {
            metaDescParts.push(`タグ: ${xmpTags.length}件 (XMP/配下)`);
          }
          xmpImportBtn.title = `XMPサイドカーから取り込み (${metaDescParts.join(' / ')})`;

          xmpImportBtn.onclick = async (e) => {
            e.stopPropagation();
            const descLines = [];
            if (hasXmpRating) {
              const rawR = xmpInfo.rating.raw_rating !== undefined ? xmpInfo.rating.raw_rating : '?';
              const pmLabel = ratingLabelMap[String(xmpInfo.rating.pm_rating)] || '可';
              descLines.push(`・評価: XMP評価 (${rawR}) → Tetheract 4段階評価「${pmLabel}」`);
            }
            if (hasXmpTags) {
              const previewTags = xmpTags.slice(0, 5).join(', ') + (xmpTags.length > 5 ? ' ほか' : '');
              descLines.push(`・タグ (${xmpTags.length}件): ${previewTags}`);
              descLines.push('※ 既存タグと混ざらないよう「XMP/」ルート配下に登録されます。');
            }
            const confirmed = typeof showConfirmModal === 'function'
              ? await showConfirmModal({
                  title: 'XMPサイドカーの取り込み',
                  subtitle: '外部現像ソフトの評価・タグを取り込み',
                  icon: 'xmp',
                  targetName: photo.file_name,
                  headingSuffix: 'のXMPサイドカーから情報を取り込みますか？',
                  descriptionLines: descLines,
                  confirmText: '取り込む',
                  confirmVariant: 'primary',
                })
              : confirm([`「${photo.file_name}」のXMPサイドカーから以下の情報を取り込みますか？`, ...descLines].join('\n'));
            if (!confirmed) return;

            try {
              const res = await fetch(`/api/photo/${photo.id}/import-xmp-metadata`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  import_rating: hasXmpRating,
                  import_tags: hasXmpTags,
                }),
              });
              if (!res.ok) throw new Error(`HTTP ${res.status}`);
              const result = await res.json();

              // 最新詳細データを再取得して画面へ反映
              const detailRes = await fetch(`/api/photo/${photo.id}`);
              if (detailRes.ok) {
                const detailData = await detailRes.json();
                Object.assign(photo, detailData);
              }
              if (typeof updateCardRatingDirectly === 'function' && photo.rating !== undefined) {
                updateCardRatingDirectly(photo.id, photo.rating);
              }
              state.activeInspectorPhotoId = photo.id;
              const isSingleSelectedTarget = state.selectedPhotoIds.size === 1 && state.selectedPhotoIds.has(photo.id);
              if (state.currentPhotoIndex < 0 && state.selectedPhotoIds.size > 0 && !isSingleSelectedTarget && typeof clearSelection === 'function') {
                clearSelection();
              }
              showSingleInspector(photo);
              if (typeof fetchTags === 'function') fetchTags();
              if (typeof fetchPhotos === 'function') fetchPhotos();
              if (typeof showToast === 'function') {
                const importedTagCount = Array.isArray(result.imported_tags) ? result.imported_tags.length : xmpTags.length;
                showToast(`XMPからメタデータを取り込みました（タグ ${importedTagCount}件）`, 'success');
              }
            } catch (err) {
              console.error('[ERROR] XMPメタデータ取込失敗:', err);
              if (typeof showToast === 'function') {
                showToast('XMPメタデータの取り込みに失敗しました', 'error');
              }
            }
          };
        } else {
          xmpImportBtn.onclick = null;
        }
      }
    } else {
      xmpBar.style.display = 'none';
      if (xmpPreviewBtn) xmpPreviewBtn.style.display = 'none';
      if (xmpImportBtn) xmpImportBtn.style.display = 'none';
    }
  }

  // クイックアクションバーのフォルダ・ファイルを開くボタン
  if (elements.inspectorOpenFolderBtn) {
    elements.inspectorOpenFolderBtn.style.display = photo.is_unlinked ? 'none' : 'inline-flex';
    elements.inspectorOpenFolderBtn.onclick = (e) => {
      e.stopPropagation(); // 大画面ビューワが開かないようにする
      const activeLid = photo.matched_link_id
        || (Array.isArray(photo.duplicates) && photo.duplicates[0]?.link_id)
        || null;
      openPhotoFolder(photo.id, activeLid);
    };
  }
  if (elements.inspectorOpenFileBtn) {
    elements.inspectorOpenFileBtn.style.display = photo.is_unlinked ? 'none' : 'inline-flex';
    const quickAdjBtn = document.getElementById('inspectorQuickAdjustBtn');
    if (quickAdjBtn) {
      quickAdjBtn.style.display = photo.is_unlinked ? 'none' : '';
    }
    elements.inspectorOpenFileBtn.onclick = (e) => {
      e.stopPropagation();
      openPhotoFile(photo.id);
    };
  }
  const inspectorTakeoutBtn = document.getElementById('inspectorTakeoutBtn');
  if (inspectorTakeoutBtn) {
    inspectorTakeoutBtn.style.display = photo.is_unlinked ? 'none' : 'inline-flex';
    inspectorTakeoutBtn.onclick = (e) => {
      e.stopPropagation();
      if (typeof window.openSmartTakeoutModal === 'function') {
        window.openSmartTakeoutModal([photo.id]);
      }
    };
  }
  const inspectorArtFramerBtn = document.getElementById('inspectorArtFramerBtn');
  if (inspectorArtFramerBtn) {
    inspectorArtFramerBtn.style.display = photo.is_unlinked ? 'none' : 'inline-flex';
    inspectorArtFramerBtn.onclick = (e) => {
      e.stopPropagation();
      if (typeof window.openArtFramerModal === 'function') {
        window.openArtFramerModal([photo.id], 'for_x');
      }
    };
  }

  // storage内写真のみファイル名変更ボタンを表示
  const renameExifBtn = document.getElementById('inspectorRenameExifBtn');
  const inStorage = typeof window.isPhotoInStorage === 'function' ? window.isPhotoInStorage(photo) : false;
  if (renameExifBtn) {
    renameExifBtn.style.display = inStorage ? 'inline-flex' : 'none';
    renameExifBtn.onclick = (e) => {
      e.stopPropagation();
      if (typeof window.openStorageRenameModal === 'function') {
        window.openStorageRenameModal([photo.id]);
      }
    };
  }

  const stackPhotos = photo.stack_photos || [];
  const isStackGroup = stackPhotos.length > 1;
  const ratingSection = elements.inspectorRatingBtns ? elements.inspectorRatingBtns.closest('.inspector-rating-section') : null;
  if (ratingSection) {
    // スタック表示時は各コマ行にインライン評価セレクタを表示するため、上部の大きな評価セレクタは隠す
    ratingSection.style.display = isStackGroup ? 'none' : '';
  }

  // 評価ボタンの描画（即時反映）
  elements.inspectorRatingBtns.querySelectorAll('.rating-btn').forEach(btn => {
    const ratingVal = parseInt(btn.dataset.rating, 10);
    btn.classList.toggle('active', photo.rating === ratingVal);
    btn.onclick = async (e) => {
      e.stopPropagation();
      const newRating = (photo.rating === ratingVal) ? 0 : ratingVal;

      // 1. オブジェクト自身の評価プロパティを即時更新
      photo.rating = newRating;

      // 2. インスペクタ上の評価ボタンの active クラスを即時更新
      elements.inspectorRatingBtns.querySelectorAll('.rating-btn').forEach(b => {
        const bVal = parseInt(b.dataset.rating, 10);
        b.classList.toggle('active', bVal === newRating);
      });

      // 3. グリッド上の写真カードDOMを即時更新
      updateCardRatingDirectly(photo.id, newRating);

      // 4. API送信 & グローバル同期
      await updatePhotoRating(photo.id, newRating);
    };
  });

  // 常時表示EXIFサマリ（ファーストビュー）を更新
  updateQuickExifSummary(photo);

  // GPS情報の有無によるタブバッジ表示
  const hasGps = photo.latitude != null && photo.longitude != null;
  if (elements.inspectorTabGpsDot) {
    elements.inspectorTabGpsDot.style.display = hasGps ? 'inline-block' : 'none';
  }

  // 露出ブラケット / 連写スタックの描画（RAW+JPEGペアはスタックから分離済み）
  if (elements.inspectorBracketSection) {
    if (isStackGroup) {
      elements.inspectorBracketSection.style.display = 'block';
      // スタック種別判定（重複、連写、または露出ブラケット）
      const isDuplicate = (photo.stack_type === 'duplicate');
      const biases = stackPhotos.map(sp => sp.exposure_bias || 0.0);
      const minBias = Math.min(...biases);
      const maxBias = Math.max(...biases);
      const hasExposureDiff = (maxBias - minBias) > 0.05;
      const isBurst = !isDuplicate && ((photo.stack_type === 'burst') || (!hasExposureDiff));
      const hasRaw = stackPhotos.some(sp => sp.is_raw);
      const hasJpg = stackPhotos.some(sp => !sp.is_raw);

      // 連写バーストの場合は時系列昇順（上から下へスタート→進行）で厳格にソート
      if (isBurst) {
        stackPhotos.sort((a, b) => {
          const ta = getPhotoExactTimestamp(a);
          const tb = getPhotoExactTimestamp(b);
          if (ta > 0 && tb > 0 && Math.abs(ta - tb) > 0.0001) return ta - tb;
          const nameCmp = (a.file_name || '').localeCompare(b.file_name || '', undefined, { numeric: true, sensitivity: 'base' });
          if (nameCmp !== 0) return nameCmp;
          return (a.id || 0) - (b.id || 0);
        });
      }

      const timestamps = isBurst ? stackPhotos.map(sp => getPhotoExactTimestamp(sp)) : [];
      const validTimestamps = timestamps.filter(t => t > 0);
      const startT = validTimestamps.length > 0 ? validTimestamps[0] : 0;
      const hasDiff = (startT > 0) && timestamps.some(t => Math.abs(t - startT) > 0.005);

      if (isDuplicate) {
        elements.inspectorBracketLabel.textContent = `重複写真グループ (${stackPhotos.length}枚)`;
        elements.inspectorBracketTypeBadge.textContent = 'DUP';
      } else if (isBurst) {
        elements.inspectorBracketLabel.textContent = `連写グループ (${stackPhotos.length}枚)`;
        elements.inspectorBracketTypeBadge.textContent = 'BURST';
      } else {
        const rawSuffix = (hasRaw && hasJpg) ? ' | RAW+JPG' : '';
        elements.inspectorBracketLabel.textContent = `露出ブラケット (${stackPhotos.length}枚${rawSuffix})`;
        elements.inspectorBracketTypeBadge.textContent = 'BKT';
      }
      elements.inspectorBracketList.innerHTML = '';

      stackPhotos.forEach((sp, idx) => {
        const item = document.createElement('div');
        item.className = 'inspector-bracket-item';
        item.dataset.photoId = String(sp.id);
        if (sp.id === photo.id) item.classList.add('active');
        if (Number(sp.rating ?? 0) === -1) item.classList.add('is-discarded');

        // 露出補正、連写秒ズレ、またはフォルダ名
        let biasClass = 'normal';
        let biasText = '±0.0 EV';

        if (isDuplicate) {
          const rawDir = sp.directory_path || '';
          const folderParts = rawDir.split(/[\\/]/).filter(Boolean);
          const folderName = folderParts.length > 0 ? folderParts[folderParts.length - 1] : 'フォルダ';
          biasText = folderName;
        } else if (isBurst) {
          if (idx === 0) {
            biasText = '0.00s';
          } else if (hasDiff && timestamps[idx] > 0 && startT > 0) {
            const diffSec = timestamps[idx] - startT;
            biasText = `+${diffSec.toFixed(2)}s`;
          } else {
            biasText = `+${idx}`;
          }
        } else {
          const biasVal = sp.exposure_bias || 0.0;
          if (biasVal > 0.05) {
            biasClass = 'over';
            biasText = `+${biasVal.toFixed(2)} EV`;
          } else if (biasVal < -0.05) {
            biasClass = 'under';
            biasText = `${biasVal.toFixed(2)} EV`;
          }
        }

        const curRate = Number(sp.rating ?? 0);
        const inlineRatingHtml = `
          <div class="bracket-inline-rating" data-photo-id="${sp.id}">
            <button type="button" class="bracket-rate-btn rate-ex${curRate === 2 ? ' active' : ''}" data-rating="2" title="優">優</button>
            <button type="button" class="bracket-rate-btn rate-gd${curRate === 1 ? ' active' : ''}" data-rating="1" title="良">良</button>
            <button type="button" class="bracket-rate-btn rate-nm${curRate === 0 ? ' active' : ''}" data-rating="0" title="可">可</button>
            <button type="button" class="bracket-rate-btn rate-rj${curRate === -1 ? ' active' : ''}" data-rating="-1" title="棄">棄</button>
          </div>
        `;

        const formatPill = sp.is_raw
          ? `<span class="bracket-format-pill raw">${escapeHtml(sp.raw_format ? sp.raw_format.replace('.', '').toUpperCase() : 'RAW')}</span>`
          : `<span class="bracket-format-pill jpg">JPG</span>`;

        let detailsHtml = '';
        if (isDuplicate) {
          const sizeStr = sp.file_size ? `${(sp.file_size / (1024 * 1024)).toFixed(2)}MB` : '';
          const resStr = (sp.width && sp.height) ? `${sp.width}×${sp.height}` : '';
          detailsHtml = `
            <span>${escapeHtml(sp.file_name)}</span>
            ${resStr ? `<span>・${resStr}</span>` : ''}
            ${sizeStr ? `<span>・${sizeStr}</span>` : ''}
          `;
        } else {
          detailsHtml = `
            <span>${escapeHtml(sp.file_name)}</span>
            ${sp.shutter_speed ? `<span>・${escapeHtml(sp.shutter_speed)}</span>` : ''}
            ${sp.f_number ? `<span>・F${escapeHtml(sp.f_number)}</span>` : ''}
          `;
        }

        item.innerHTML = `
          <div class="bracket-thumb">
            <img src="${getThumbnailUrl(sp)}" alt="${escapeHtml(sp.file_name)}" loading="lazy">
          </div>
          <div class="bracket-info">
            <div class="bracket-exp-bias ${biasClass}">
              <span title="${escapeHtml(sp.directory_path || '')}">${escapeHtml(biasText)}</span>
              ${formatPill}
              ${inlineRatingHtml}
            </div>
            <div class="bracket-details" title="${escapeHtml(sp.file_path || '')}">
              ${detailsHtml}
            </div>
          </div>
        `;

        // インライン評価ボタン（優・良・可・棄）
        item.querySelectorAll('.bracket-rate-btn').forEach(rBtn => {
          rBtn.addEventListener('click', async (e) => {
            e.stopPropagation();
            const targetRate = parseInt(rBtn.dataset.rating, 10);
            const currentRate = Number(sp.rating ?? 0);
            const nextRate = (currentRate === targetRate && targetRate !== 0) ? 0 : targetRate;
            sp.rating = nextRate;
            item.classList.toggle('is-discarded', nextRate === -1);
            item.querySelectorAll('.bracket-rate-btn').forEach(b => {
              const bVal = parseInt(b.dataset.rating, 10);
              b.classList.toggle('active', bVal === nextRate);
            });
            await updatePhotoRating(sp.id, nextRate);
          });
        });

        item.title = `${sp.file_name} (${biasText})\nクリック: 上部にプレビュー表示\nダブルクリック: ライトボックスで全画面表示`;

        // 1. アイテム全体のシングルクリックで即座に上部プレビューを切り替え
        item.addEventListener('click', async (e) => {
          if (e.target.closest('.bracket-inline-rating')) return;

          // 角ボタンのアクティブ表示（オレンジ枠）を即時切り替え
          elements.inspectorBracketList.querySelectorAll('.inspector-bracket-item').forEach(it => it.classList.remove('active'));
          item.classList.add('active');

          // 上部の固定プレビュー画像を即時更新
          if (elements.inspectorThumb) {
            elements.inspectorThumb.src = getThumbnailUrl(sp);
            if (elements.inspectorThumb.complete && typeof window.refreshInspectorHistogram === 'function') {
              window.refreshInspectorHistogram();
            }
          }
          updateQuickExifSummary(sp);

          // 上部プレビュー枠ダブルクリック時のライトボックス対象もこの sp に切り替え
          if (elements.inspectorPreviewWrapper) {
            elements.inspectorPreviewWrapper.onclick = null;
            elements.inspectorPreviewWrapper.ondblclick = () => {
              openLightboxForStackMember(sp, photo);
            };
          }

          // クイックアクションバーのフォルダ・ファイルを開くボタンの対象もこの sp に切り替え
          if (elements.inspectorOpenFolderBtn) {
            elements.inspectorOpenFolderBtn.onclick = (e) => {
              e.stopPropagation();
              const spActiveLid = sp.matched_link_id
                || (Array.isArray(sp.duplicates) && sp.duplicates[0]?.link_id)
                || null;
              openPhotoFolder(sp.id, spActiveLid);
            };
          }
          if (elements.inspectorOpenFileBtn) {
            elements.inspectorOpenFileBtn.onclick = (e) => {
              e.stopPropagation();
              openPhotoFile(sp.id);
            };
          }
          if (inspectorTakeoutBtn) {
            inspectorTakeoutBtn.onclick = (e) => {
              e.stopPropagation();
              if (typeof window.openSmartTakeoutModal === 'function') {
                window.openSmartTakeoutModal([sp.id]);
              }
            };
          }
          if (inspectorArtFramerBtn) {
            inspectorArtFramerBtn.onclick = (e) => {
              e.stopPropagation();
              if (typeof window.openArtFramerModal === 'function') {
                window.openArtFramerModal([sp.id], 'for_x');
              }
            };
          }

          const spInStorage = typeof window.isPhotoInStorage === 'function' ? window.isPhotoInStorage(sp) : false;
          if (renameExifBtn) {
            renameExifBtn.style.display = spInStorage ? 'inline-flex' : 'none';
            renameExifBtn.onclick = (e) => {
              e.stopPropagation();
              if (typeof window.openStorageRenameModal === 'function') {
                window.openStorageRenameModal([sp.id]);
              }
            };
          }

          state.activeInspectorPhotoId = sp.id;

          // バックグラウンドで完全な詳細メタデータを取得してインスペクタ全体を同期
          if (sp.id !== photo.id) {
            try {
              let detailPhoto = null;
              const res = await fetch(_buildPhotoDetailUrl(sp.id));
              if (res.ok) {
                detailPhoto = await res.json();
              } else {
                const photoRes = await fetch(`/api/photos?search=${encodeURIComponent(sp.file_name)}&stacked=false`);
                if (!photoRes.ok) throw new Error(`写真情報の取得に失敗しました (HTTP ${photoRes.status})`);
                const pData = await photoRes.json();
                if (pData.photos && pData.photos.length > 0) {
                  detailPhoto = pData.photos[0];
                }
              }
              if (detailPhoto) {
                const keepTags = Array.isArray(sp.tags) ? sp.tags : null;
                const keepTagDetails = Array.isArray(sp.tag_details) ? sp.tag_details : null;
                const keepRating = sp.rating;
                for (const [k, v] of Object.entries(detailPhoto)) {
                  if (k === 'stack_photos' || k === 'stack_count') continue;
                  sp[k] = v;
                }
                if (keepTags) {
                  sp.tags = keepTags;
                  sp.tag_details = keepTagDetails;
                }
                if (keepRating !== undefined) {
                  sp.rating = keepRating;
                }
                sp._detailLoaded = true;
                if (state.activeInspectorPhotoId === sp.id) {
                  showSingleInspector(sp);
                }
              }
            } catch (err) {
              console.error('写真切り替え失敗:', err);
            }
          }
        });

        // 2. ダブルクリックで直接ライトボックスで全画面表示
        item.addEventListener('dblclick', (e) => {
          e.stopPropagation();
          if (e.target.closest('.bracket-inline-rating')) return;
          openLightboxForStackMember(sp, photo);
        });

        elements.inspectorBracketList.appendChild(item);
      });

      // 3枚より多い場合はエキスパンダ（4コマ目以降を折りたたみ・展開）
      const MAX_COLLAPSED_COUNT = 3;
      const isLargeStack = stackPhotos.length > MAX_COLLAPSED_COUNT;

      if (elements.inspectorBracketExpanderBtn) {
        if (isLargeStack) {
          elements.inspectorBracketExpanderBtn.style.display = 'flex';

          // 展開時に下部タブバーが画面内にしっかり残る理想の最大高さを算出
          // （約6コマ分を快適に一覧できる約380pxを上限とし、画面が小さい場合はさらに縮小）
          const calcAvailableMaxHeight = () => {
            const IDEAL_HEIGHT = 380;
            if (!elements.inspectorBody) return IDEAL_HEIGHT;

            // inspectorBodyの表示高さから、下部タブとマージンの最低必要分（約150px）を確保
            const safeMax = Math.max(180, elements.inspectorBody.clientHeight - 150);
            return Math.min(IDEAL_HEIGHT, safeMax);
          };

          // アクティブなコマが4枚目以降にあれば最初から展開、そうでなければ初期状態は折りたたみ
          const activeIdx = stackPhotos.findIndex(sp => sp.id === photo.id);
          let isCollapsed = (activeIdx < 0 || activeIdx < MAX_COLLAPSED_COUNT);

          const updateExpanderState = () => {
            elements.inspectorBracketList.classList.toggle('is-collapsed', isCollapsed);
            const hiddenCount = stackPhotos.length - MAX_COLLAPSED_COUNT;
            elements.inspectorBracketExpanderBtn.textContent = isCollapsed
              ? `▼ 他 ${hiddenCount} 枚を表示`
              : `▲ 折りたたむ`;

            if (isCollapsed) {
              elements.inspectorBracketList.style.maxHeight = '';
            } else {
              const maxH = calcAvailableMaxHeight();
              if (maxH) {
                elements.inspectorBracketList.style.maxHeight = `${maxH}px`;
              }
              // 展開時にアクティブコマが見える位置へ自動スクロール
              requestAnimationFrame(() => {
                const activeItem = elements.inspectorBracketList.querySelector('.inspector-bracket-item.active');
                if (activeItem) {
                  activeItem.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
                }
              });
            }
          };

          updateExpanderState();

          elements.inspectorBracketExpanderBtn.onclick = (e) => {
            e.stopPropagation();
            isCollapsed = !isCollapsed;
            updateExpanderState();
          };
        } else {
          elements.inspectorBracketList.classList.remove('is-collapsed');
          elements.inspectorBracketList.style.maxHeight = '';
          elements.inspectorBracketExpanderBtn.style.display = 'none';
        }
      }
    } else {
      elements.inspectorBracketSection.style.display = 'none';
      if (elements.inspectorBracketExpanderBtn) {
        elements.inspectorBracketExpanderBtn.style.display = 'none';
      }
    }
  }

  // 各タブを dirty としてマークし、現在表示中のアクティブタブのみを描画（非表示タブは切替時まで遅延）
  _inspectorCurrentPhoto = photo;
  _inspectorDirtyTabs.add('tags');
  _inspectorDirtyTabs.add('exif');
  _inspectorDirtyTabs.add('map');
  switchInspectorTab(state.inspectorActiveTab, { immediate: false });
}

/**
 * 指定タブが dirty の場合に単一写真向けのタブ内容を描画する
 */
function _flushInspectorTabIfDirty(tabName, options = {}) {
  const photo = _inspectorCurrentPhoto;
  if (!photo || !_inspectorDirtyTabs.has(tabName)) return;
  if (state.selectedPhotoIds && state.selectedPhotoIds.size > 1) return;
  _inspectorDirtyTabs.delete(tabName);

  if (tabName === 'tags') {
    _renderSingleInspectorTagsTab(photo, options);
  } else if (tabName === 'exif') {
    _renderSingleInspectorExifTab(photo);
  } else if (tabName === 'map') {
    _renderSingleInspectorMapTab(photo);
  }
}

/**
 * 単一写真の「タグ」タブ描画（全タグツリー構築は連続移動時の負荷を抑えるため軽量デバウンス対応）
 */
function _renderSingleInspectorTagsTab(photo, options = {}) {
  renderInspectorTagChips(photo);

  if (elements.inspectorColorGrid) {
    renderInspectorColorPalette(elements.inspectorColorGrid, photo, false);
  }

  const aiBtn = elements.inspectorAiTagBtn || document.getElementById('inspectorAiTagBtn');
  if (aiBtn) {
    aiBtn.onclick = async () => {
      await triggerAiTagForSinglePhoto(photo.id, aiBtn);
    };
  }
  const aiColorBtn = document.getElementById('inspectorAiColorTagBtn');
  if (aiColorBtn) {
    aiColorBtn.onclick = async () => {
      if (typeof batchRetagAiColorSelection === 'function') {
        await batchRetagAiColorSelection();
      }
    };
  }

  if (_inspectorQuickTreeDebounceTimer) {
    clearTimeout(_inspectorQuickTreeDebounceTimer);
    _inspectorQuickTreeDebounceTimer = null;
  }

  const targetId = photo.id;
  const runQuickTree = () => {
    if (state.selectedPhotoIds && state.selectedPhotoIds.size > 1) return;
    if (_inspectorCurrentPhoto && _inspectorCurrentPhoto.id !== targetId) return;
    if (state.inspectorActiveTab !== 'tags') {
      _inspectorDirtyTabs.add('tags');
      return;
    }
    renderInspectorQuickTree(elements.inspectorQuickTree, async (chosenTag) => {
      await addTagToPhoto(photo.id, chosenTag, photo);
    });
  };

  if (options.immediateTree) {
    runQuickTree();
  } else {
    _inspectorQuickTreeDebounceTimer = setTimeout(() => {
      _inspectorQuickTreeDebounceTimer = null;
      runQuickTree();
    }, 65);
  }
}

/**
 * 単一写真の「詳細EXIF」タブ描画
 */
function _renderSingleInspectorExifTab(photo) {
  elements.inspectorFileName.textContent = photo.file_name;

  const pairedJpegFilePath = photo.paired_raw_path
    ? (photo.is_raw ? photo.paired_raw_path : photo.file_path)
    : null;
  const pairedRawFilePath = photo.paired_raw_path
    ? (photo.is_raw ? photo.file_path : photo.paired_raw_path)
    : null;

  if (elements.inspectorFormat) {
    if (photo.paired_raw_path) {
      elements.inspectorFormat.textContent = 'RAW+JPEG ペア（表示・情報: JPEG基準）';
      if (elements.inspectorRawPairRow) {
        elements.inspectorRawPairRow.style.display = 'block';
        const rawTargetPath = pairedRawFilePath || photo.paired_raw_path;
        const rawFileName = rawTargetPath.split(/[/\\]/).pop() || rawTargetPath;
        const rawIsOffline = Boolean(!photo.is_raw && photo.paired_is_offline);
        elements.inspectorRawPairPath.textContent = rawIsOffline ? `${rawFileName} (未接続)` : rawFileName;
        elements.inspectorRawPairPath.title = rawIsOffline
          ? `RAW未接続（JPEGは接続中）: ${rawTargetPath}`
          : rawTargetPath;
      }
      if (elements.inspectorOpenRawBtn) {
        elements.inspectorOpenRawBtn.style.display = photo.is_unlinked ? 'none' : '';
        elements.inspectorOpenRawBtn.onclick = async () => {
          try {
            const res = await fetch(`/api/photo/${photo.id}/open-raw`, { method: 'POST' });
            if (res.ok) {
              if (typeof window.markExternalPhotoOpened === 'function') {
                window.markExternalPhotoOpened(photo.id);
              }
            } else {
              const err = await res.json();
              if (typeof showToast === 'function') {
                showToast(err.detail || 'RAWファイルを開けませんでした', 'error');
              }
            }
          } catch (e) {
            console.error('RAWファイルを開く際のエラー:', e);
          }
        };
      }
    } else if (photo.is_raw) {
      const fmt = (photo.raw_format || 'RAW').toUpperCase().replace('.', '');
      elements.inspectorFormat.textContent = `RAW単体 (${fmt} / 表示: 内蔵プレビュー)`;
      if (elements.inspectorRawPairRow) elements.inspectorRawPairRow.style.display = 'none';
    } else {
      elements.inspectorFormat.textContent = 'JPEG単体 / 一般画像';
      if (elements.inspectorRawPairRow) elements.inspectorRawPairRow.style.display = 'none';
    }
  }

  elements.inspectorDateTaken.textContent = photo.date_taken ? photo.date_taken.replace('T', ' ') : '不明';
  elements.inspectorCamera.textContent = photo.camera_model || '不明';

  if (elements.inspectorLensRow && elements.inspectorLens) {
    if (photo.lens_model) {
      elements.inspectorLensRow.style.display = '';
      elements.inspectorLens.textContent = photo.lens_model;
      elements.inspectorLens.title = photo.lens_model;
    } else {
      elements.inspectorLensRow.style.display = 'none';
    }
  }

  if (elements.inspectorExposureRow && elements.inspectorExposureParams) {
    const hasExp = renderExposureTags(elements.inspectorExposureParams, photo);
    elements.inspectorExposureRow.style.display = hasExp ? '' : 'none';
  }

  if (elements.inspectorFocalLengthRow && elements.inspectorFocalLength) {
    if (photo.focal_length != null) {
      elements.inspectorFocalLengthRow.style.display = '';
      elements.inspectorFocalLength.textContent = `${photo.focal_length} mm`;
    } else {
      elements.inspectorFocalLengthRow.style.display = 'none';
    }
  }

  const isJpegRepPair = Boolean(photo.paired_raw_path && !photo.is_raw);
  const sizeSuffix = isJpegRepPair ? ' (JPEG)' : '';
  elements.inspectorDimensions.textContent = (photo.width && photo.height) ? `${photo.width} × ${photo.height}${sizeSuffix}` : '不明';
  elements.inspectorFileSize.textContent = `${formatBytes(photo.file_size)}${sizeSuffix}`;

  const getParentDirPath = (fp) => {
    if (!fp) return '-';
    const match = fp.match(/^(.*)[/\\][^/\\]+$/);
    let dir = match ? match[1] : fp;
    if (/^[a-zA-Z]:$/.test(dir)) dir += '\\';
    return dir;
  };

  const dups = photo.duplicates || [];
  const hasDuplicates = dups.length > 1;

  if (hasDuplicates) {
    if (elements.inspectorPathLabel) {
      elements.inspectorPathLabel.textContent = `保存パス (${dups.length}件)`;
    }
    if (elements.inspectorPathRow) {
      elements.inspectorPathRow.classList.add('is-multi-row');
    }
    elements.inspectorPath.innerHTML = `
      <div class="multi-meta-list">
        ${dups.map((dup, idx) => {
          const isCurrent = dup.is_active_context !== undefined
            ? Boolean(dup.is_active_context)
            : (dup.is_primary !== undefined ? Boolean(dup.is_primary) : (idx === 0));
          const dir = dup.is_unlinked ? '実体パス未登録（リンク消失）' : getParentDirPath(dup.file_path);
          const fullPath = dup.file_path || '';
          const offlineSuffix = (!dup.is_unlinked && dup.is_offline) ? ' (未接続)' : '';
          const linkTitle = dup.is_offline
            ? `${fullPath} (未接続)`
            : `${fullPath}\nクリックでフォルダを開く`;
          return `
            <div class="multi-meta-item${isCurrent ? ' active' : ''}" data-photo-id="${dup.id}" data-link-id="${dup.link_id || ''}">
              ${dup.is_unlinked ? `
                <span class="multi-meta-text" style="color:var(--warning, #e67e22);">実体パス未登録</span>
              ` : `
                <a href="javascript:void(0)" class="multi-meta-link" data-photo-id="${dup.id}" data-link-id="${dup.link_id || ''}" title="${escapeHtml(linkTitle)}">${escapeHtml(dir)}${escapeHtml(offlineSuffix)}</a>
              `}
            </div>
          `;
        }).join('')}
      </div>
    `;
    elements.inspectorPath.title = '';
  } else {
    if (elements.inspectorPathLabel) {
      elements.inspectorPathLabel.textContent = '保存パス';
    }
    const normDirKey = (dirStr) => String(dirStr || '').replace(/\//g, '\\').replace(/[\\]+$/, '').toLowerCase();
    if (photo.is_unlinked) {
      if (elements.inspectorPathRow) elements.inspectorPathRow.classList.remove('is-multi-row');
      elements.inspectorPath.innerHTML = '<span style="color:var(--warning, #e67e22);">実体パス未登録（リンク消失）</span>';
      elements.inspectorPath.title = photo.file_path ? `元の保存パス: ${photo.file_path}` : '実体ファイルとの紐付けが外れています';
    } else if (photo.paired_raw_path && pairedJpegFilePath && pairedRawFilePath) {
      const jpegDir = getParentDirPath(pairedJpegFilePath);
      const rawDir = getParentDirPath(pairedRawFilePath);
      const rawOfflineNote = (!photo.is_raw && photo.paired_is_offline) ? ' (未接続)' : '';
      if (normDirKey(jpegDir) === normDirKey(rawDir)) {
        if (elements.inspectorPathRow) elements.inspectorPathRow.classList.remove('is-multi-row');
        elements.inspectorPath.textContent = jpegDir;
        elements.inspectorPath.title = `JPEG: ${pairedJpegFilePath}\nRAW: ${pairedRawFilePath}`;
      } else {
        if (elements.inspectorPathRow) elements.inspectorPathRow.classList.add('is-multi-row');
        const jpegLinkHtml = photo.is_raw
          ? `<span class="multi-meta-text" title="JPEG: ${escapeHtml(pairedJpegFilePath)}">JPG: ${escapeHtml(jpegDir)}</span>`
          : `<a href="javascript:void(0)" class="multi-meta-link" data-photo-id="${photo.id}" title="${escapeHtml(pairedJpegFilePath)}&#10;クリックでフォルダを開く">JPG: ${escapeHtml(jpegDir)}</a>`;
        elements.inspectorPath.innerHTML = `
          <div class="multi-meta-list">
            <div class="multi-meta-item active" data-photo-id="${photo.id}">
              ${jpegLinkHtml}
            </div>
            <div class="multi-meta-item active" data-photo-id="${photo.id}">
              <span class="multi-meta-text" title="RAW${escapeHtml(rawOfflineNote)}: ${escapeHtml(pairedRawFilePath)}">RAW: ${escapeHtml(rawDir)}${escapeHtml(rawOfflineNote)}</span>
            </div>
          </div>
        `;
        elements.inspectorPath.title = '';
      }
    } else if (photo.file_path) {
      if (elements.inspectorPathRow) elements.inspectorPathRow.classList.remove('is-multi-row');
      elements.inspectorPath.textContent = getParentDirPath(photo.file_path);
      elements.inspectorPath.title = photo.file_path;
    } else {
      if (elements.inspectorPathRow) elements.inspectorPathRow.classList.remove('is-multi-row');
      elements.inspectorPath.textContent = '-';
      elements.inspectorPath.title = '';
    }
  }

  if (elements.inspectorVolumeRow) {
    if (hasDuplicates) {
      if (elements.inspectorVolumeLabel) {
        elements.inspectorVolumeLabel.textContent = `保存ボリューム (${dups.length}件)`;
      }
      elements.inspectorVolumeRow.classList.add('is-multi-row');
      elements.inspectorVolumeRow.style.display = '';
      elements.inspectorVolume.innerHTML = `
        <div class="multi-meta-list">
          ${dups.map((dup, idx) => {
            const isCurrent = dup.is_active_context !== undefined
              ? Boolean(dup.is_active_context)
              : (dup.is_primary !== undefined ? Boolean(dup.is_primary) : (idx === 0));
            const label = (formatInspectorVolumeInfo(dup) || {}).fullText || (dup.volume_label || 'ラベルなし');
            const dupVol = formatInspectorVolumeInfo(dup);
            const dupSerial = (dup.volume_serial || '').trim();
            const actionsHtml = dupSerial ? `<span class="inspector-vol-actions" style="margin-left:auto; display:inline-flex; gap:4px;"><button type="button" class="btn-xs-action inspector-vol-filter-btn" data-volume-serial="${escapeHtml(dupSerial)}" data-filter-title="${escapeHtml(dupVol ? dupVol.filterTitle : dupSerial)}" data-is-offline="${dup.is_offline ? '1' : '0'}" title="このメディアの写真のみ表示">絞込</button><button type="button" class="btn-xs-action inspector-vol-rename-btn" data-volume-serial="${escapeHtml(dupSerial)}" data-custom-name="${escapeHtml(dup.volume_custom_name || '')}" data-vol-label="${escapeHtml(dup.volume_label || '')}" data-drive="${escapeHtml(dup.volume_drive || '')}" title="メディアの識別名（ニックネーム）を設定">識別名</button></span>` : '';
            return `
              <div class="multi-meta-item${isCurrent ? ' active' : ''}" data-photo-id="${dup.id}" title="クリックで写真切り替え">
                <span class="multi-meta-text" style="display:flex; align-items:center; justify-content:space-between; gap:6px; width:100%;"><span>${escapeHtml(label)}</span>${actionsHtml}</span>
              </div>
            `;
          }).join('')}
        </div>
      `;
      elements.inspectorVolume.title = '';
    } else {
      if (elements.inspectorVolumeLabel) {
        elements.inspectorVolumeLabel.textContent = '保存ボリューム';
      }
      elements.inspectorVolumeRow.classList.remove('is-multi-row');
      const singleVol = formatInspectorVolumeInfo(photo);
      if (singleVol) {
        elements.inspectorVolumeRow.style.display = '';
        const actionsHtml = singleVol.serial ? `<span class="inspector-vol-actions" style="margin-left:6px; display:inline-flex; gap:4px;"><button type="button" class="btn-xs-action inspector-vol-filter-btn" data-volume-serial="${escapeHtml(singleVol.serial)}" data-filter-title="${escapeHtml(singleVol.filterTitle)}" data-is-offline="${singleVol.isOffline ? '1' : '0'}" title="このメディアの写真のみ表示">絞込</button><button type="button" class="btn-xs-action inspector-vol-rename-btn" data-volume-serial="${escapeHtml(singleVol.serial)}" data-custom-name="${escapeHtml(singleVol.customName)}" data-vol-label="${escapeHtml(singleVol.volLabel)}" data-drive="${escapeHtml(singleVol.drive)}" title="メディアの識別名（ニックネーム）を設定">識別名</button></span>` : '';
        elements.inspectorVolume.innerHTML = `<span style="display:inline-flex; align-items:center; flex-wrap:wrap; gap:4px;"><span>${escapeHtml(singleVol.fullText)}</span>${actionsHtml}</span>`;
        elements.inspectorVolume.title = singleVol.tooltip;
      } else {
        elements.inspectorVolumeRow.style.display = 'none';
      }
    }
  }
}

/**
 * 単一写真の「地図・GPS」タブ描画（タイマー重複を排除して表示中のみLeafletを更新）
 */
function _renderSingleInspectorMapTab(photo) {
  if (_inspectorMapTimer) {
    clearTimeout(_inspectorMapTimer);
    _inspectorMapTimer = null;
  }

  if (photo.latitude != null && photo.longitude != null) {
    elements.inspectorGpsRow.style.display = '';
    const sourceLabel = photo.gps_source === 'copied'
      ? '<span class="gps-source-badge copied">COPIED</span>'
      : photo.gps_source === 'inferred'
        ? '<span class="gps-source-badge inferred" title="スマホ写真から準用">準用</span>'
        : photo.gps_source === 'exif'
          ? '<span class="gps-source-badge exif">EXIF</span>'
          : '';
    elements.inspectorGpsVal.innerHTML = `${photo.latitude.toFixed(5)}, ${photo.longitude.toFixed(5)} ${sourceLabel}`;

    const locParts = [photo.country, photo.state, photo.city].filter(Boolean);
    if (elements.inspectorLocationRow && elements.inspectorLocationVal) {
      if (locParts.length > 0) {
        elements.inspectorLocationRow.style.display = '';
        elements.inspectorLocationVal.textContent = locParts.join(' / ');
      } else {
        elements.inspectorLocationRow.style.display = 'none';
      }
    }

    elements.inspectorMiniMap.style.display = 'block';
    if (elements.inspectorGpsBtnBar) elements.inspectorGpsBtnBar.style.display = 'flex';
    elements.inspectorGpsActions.style.display = 'none';

    if (typeof L !== 'undefined') {
      const targetId = photo.id;
      const lat = photo.latitude;
      const lng = photo.longitude;
      _inspectorMapTimer = setTimeout(() => {
        _inspectorMapTimer = null;
        if (_inspectorCurrentPhoto && _inspectorCurrentPhoto.id !== targetId) return;
        if (state.inspectorActiveTab !== 'map') {
          _inspectorDirtyTabs.add('map');
          return;
        }
        if (state._inspectorMap) {
          state._inspectorMap.setView([lat, lng], 14);
          if (state._inspectorMarker) {
            state._inspectorMarker.setLatLng([lat, lng]);
          }
        } else {
          state._inspectorMap = L.map(elements.inspectorMiniMap, {
            zoomControl: false,
            attributionControl: false,
            dragging: true,
            scrollWheelZoom: false,
          }).setView([lat, lng], 14);
          L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
            maxZoom: 18,
          }).addTo(state._inspectorMap);
          state._inspectorMarker = L.marker([lat, lng]).addTo(state._inspectorMap);
        }
        state._inspectorMap.invalidateSize();
      }, 75);
    }
  } else {
    elements.inspectorGpsRow.style.display = 'none';
    if (elements.inspectorLocationRow) elements.inspectorLocationRow.style.display = 'none';
    elements.inspectorMiniMap.style.display = 'none';
    if (elements.inspectorGpsBtnBar) elements.inspectorGpsBtnBar.style.display = 'none';
    elements.inspectorGpsActions.style.display = 'flex';

    if (state._inspectorMap) {
      state._inspectorMap.remove();
      state._inspectorMap = null;
      state._inspectorMarker = null;
    }

    elements.inspectorCopyGpsBtn.onclick = () => showGpsCandidateModal(photo);
  }
}


// --- GPS コピー候補モーダル ---

// --- GPS コピー候補モーダル ---

async function showGpsCandidateModal(photo) {
  try {
    const res = await fetch(`/api/photo/${photo.id}/gps-candidates?minutes=60`);
    if (!res.ok) throw new Error(`GPS候補の取得に失敗しました (HTTP ${res.status})`);
    const data = await res.json();
    const candidates = data.candidates || [];
    const beforeCand = data.before || null;
    const afterCand = data.after || null;

    // モーダルを生成
    const overlay = document.createElement('div');
    overlay.className = 'gps-candidate-overlay';

    const modal = document.createElement('div');
    modal.className = 'gps-candidate-modal';

    const header = document.createElement('div');
    header.className = 'gps-candidate-header';
    header.innerHTML = `
      <h3>近隣のジオタグ付き写真 (±60分)</h3>
      <button class="modal-close-btn gps-close-btn">&times;</button>
    `;
    modal.appendChild(header);

    // 共通コピー処理
    const applyCandidate = async (c) => {
      try {
        const copyRes = await fetch(`/api/photo/${photo.id}/copy-gps`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ source_photo_id: c.id }),
        });
        if (copyRes.ok) {
          overlay.remove();
          photo.latitude = c.latitude;
          photo.longitude = c.longitude;
          photo.gps_source = 'copied';
          photo.country = c.country;
          photo.state = c.state;
          photo.city = c.city;

          const instances = typeof findAllPhotoInstancesById === 'function'
            ? findAllPhotoInstancesById(photo.id)
            : state.photos.filter(p => p.id === photo.id);
          instances.forEach(inst => {
            inst.latitude = c.latitude;
            inst.longitude = c.longitude;
            inst.gps_source = 'copied';
            inst.country = c.country;
            inst.state = c.state;
            inst.city = c.city;
          });
          state.activeInspectorPhotoId = photo.id;
          const isSingleSelectedTarget = state.selectedPhotoIds.size === 1 && state.selectedPhotoIds.has(photo.id);
          if (state.currentPhotoIndex < 0 && state.selectedPhotoIds.size > 0 && !isSingleSelectedTarget && typeof clearSelection === 'function') {
            clearSelection();
          }
          showSingleInspector(photo);
          if (window.loadLocationTree) window.loadLocationTree();
          if (state.activeLocation && typeof fetchPhotos === 'function') {
            await fetchPhotos();
          }
          if (typeof showToast === 'function') {
            showToast('スマホ写真からジオタグを準用しました', 'success', 3000);
          }
        } else {
          const err = await copyRes.json();
          if (typeof showToast === 'function') {
            showToast(err.detail || 'GPSコピーに失敗しました', 'error');
          } else {
            console.error('[INSPECTOR] GPSコピー失敗:', err.detail || err);
          }
        }
      } catch (e) {
        console.error('GPS copy error:', e);
      }
    };

    const bodyContainer = document.createElement('div');
    bodyContainer.className = 'gps-candidate-body';

    if (candidates.length === 0) {
      bodyContainer.innerHTML = '<div class="gps-candidate-empty">±60分以内にGPS付き写真が見つかりませんでした。<br>スマホで撮影した写真をスキャンしてみてください。</div>';
    } else {
      // 1. 直前 / 直後 比較セクション（どっちにする？）
      if (beforeCand || afterCand) {
        const compareSection = document.createElement('div');
        compareSection.className = 'gps-compare-section';
        compareSection.innerHTML = `
          <div class="gps-compare-title">
            <span>直前 / 直後の候補から選ぶ</span>
          </div>
          <div class="gps-compare-grid"></div>
        `;
        const grid = compareSection.querySelector('.gps-compare-grid');

        const formatLoc = (c) => [c.state, c.city].filter(Boolean).join(' ') || c.country || '場所不明';

        if (beforeCand) {
          const bCard = document.createElement('div');
          bCard.className = 'gps-compare-card card-before';
          const diffMin = Math.abs(beforeCand.time_diff_signed || 0).toFixed(0);
          bCard.innerHTML = `
            <div class="gps-compare-badge">◀ 撮影前 (${diffMin}分前)</div>
            <img class="gps-compare-thumb" src="${getThumbnailUrl(beforeCand)}" alt="" loading="lazy">
            <div class="gps-compare-info">
              <div class="gps-compare-loc">${escapeHtml(formatLoc(beforeCand))}</div>
              <div class="gps-compare-meta">${escapeHtml(beforeCand.camera_model || '不明')}</div>
              <div class="gps-compare-time">${escapeHtml(beforeCand.date_taken || '')}</div>
            </div>
            <button class="btn btn-primary btn-sm gps-adopt-btn">この位置を採用</button>
          `;
          bCard.querySelector('.gps-adopt-btn').addEventListener('click', () => applyCandidate(beforeCand));
          grid.appendChild(bCard);
        }

        if (afterCand) {
          const aCard = document.createElement('div');
          aCard.className = 'gps-compare-card card-after';
          const diffMin = Math.abs(afterCand.time_diff_signed || 0).toFixed(0);
          aCard.innerHTML = `
            <div class="gps-compare-badge">撮影後 ▶ (${diffMin}分後)</div>
            <img class="gps-compare-thumb" src="${getThumbnailUrl(afterCand)}" alt="" loading="lazy">
            <div class="gps-compare-info">
              <div class="gps-compare-loc">${escapeHtml(formatLoc(afterCand))}</div>
              <div class="gps-compare-meta">${escapeHtml(afterCand.camera_model || '不明')}</div>
              <div class="gps-compare-time">${escapeHtml(afterCand.date_taken || '')}</div>
            </div>
            <button class="btn btn-primary btn-sm gps-adopt-btn">この位置を採用</button>
          `;
          aCard.querySelector('.gps-adopt-btn').addEventListener('click', () => applyCandidate(afterCand));
          grid.appendChild(aCard);
        }

        bodyContainer.appendChild(compareSection);
      }

      // 2. その他のすべての候補一覧
      if (candidates.length > 2) {
        const subListTitle = document.createElement('div');
        subListTitle.className = 'gps-all-candidates-title';
        subListTitle.textContent = `その他の候補 (${candidates.length}件)`;
        bodyContainer.appendChild(subListTitle);

        const list = document.createElement('div');
        list.className = 'gps-candidate-list';

        candidates.forEach(c => {
          const item = document.createElement('div');
          item.className = 'gps-candidate-item';
          const timeDiff = c.time_diff_min != null ? c.time_diff_min.toFixed(1) : '?';
          const locStr = [c.state, c.city].filter(Boolean).join(' ') || '';
          item.innerHTML = `
            <img class="gps-candidate-thumb" src="${getThumbnailUrl(c)}" alt="" loading="lazy">
            <div class="gps-candidate-info">
              <div class="gps-candidate-name">${escapeHtml(c.file_name)} ${locStr ? `<span class="badge-sub">${escapeHtml(locStr)}</span>` : ''}</div>
              <div class="gps-candidate-meta">
                ${escapeHtml(c.camera_model || '不明')} ・ ${timeDiff}分差 ・ ${c.latitude.toFixed(4)}, ${c.longitude.toFixed(4)}
              </div>
            </div>
          `;
          item.addEventListener('click', () => applyCandidate(c));
          list.appendChild(item);
        });
        bodyContainer.appendChild(list);
      }
    }

    const mapContainer = document.createElement('div');
    mapContainer.className = 'gps-candidate-map';
    mapContainer.style.cssText = 'height: 180px; width: 100%; border-radius: 6px; margin-top: 10px; overflow: hidden;';
    if (candidates.length > 0) {
      bodyContainer.appendChild(mapContainer);
    }

    modal.appendChild(bodyContainer);
    overlay.appendChild(modal);
    document.body.appendChild(overlay);

    let candidateMap = null;
    let mapInitTimer = null;
    const closeCandidateModal = () => {
      if (mapInitTimer) {
        clearTimeout(mapInitTimer);
        mapInitTimer = null;
      }
      if (candidateMap) {
        try { candidateMap.remove(); } catch (_) {}
        candidateMap = null;
      }
      overlay.remove();
    };

    // 閉じるボタン
    header.querySelector('.gps-close-btn').addEventListener('click', closeCandidateModal);
    overlay.addEventListener('click', (e) => {
      if (e.target === overlay) closeCandidateModal();
    });

    // 候補ミニマップに全候補をプロット
    if (typeof L !== 'undefined' && candidates.length > 0 && mapContainer.isConnected) {
      mapInitTimer = setTimeout(() => {
        mapInitTimer = null;
        if (!overlay.isConnected || !mapContainer.isConnected) return;
        candidateMap = L.map(mapContainer, {
          zoomControl: true,
          attributionControl: false,
          scrollWheelZoom: true,
        });
        L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
          maxZoom: 18,
        }).addTo(candidateMap);
        const bounds = L.latLngBounds([]);
        candidates.forEach(c => {
          const marker = L.marker([c.latitude, c.longitude]).addTo(candidateMap);
          marker.bindTooltip(c.file_name, { direction: 'top' });
          bounds.extend([c.latitude, c.longitude]);
        });
        if (bounds.isValid()) {
          candidateMap.fitBounds(bounds, { padding: [20, 20], maxZoom: 15 });
        }
        candidateMap.invalidateSize();
      }, 150);
    } else if (mapContainer) {
      mapContainer.style.display = 'none';
    }
  } catch (err) {
    console.error('GPS candidates error:', err);
  }
}

/**
 * 複数写真の一括編集モード表示 (マルチ選択時)
 */
function showBatchInspector() {
  if (_inspectorDetailFetchTimer) {
    clearTimeout(_inspectorDetailFetchTimer);
    _inspectorDetailFetchTimer = null;
  }
  elements.inspectorSingleView.style.display = 'none';
  elements.inspectorBatchView.style.display = 'block';
  if (elements.inspectorFixedPreview) elements.inspectorFixedPreview.style.display = 'none';
  if (elements.inspectorOpenFolderBtn) {
    elements.inspectorOpenFolderBtn.style.display = 'none';
  }
  if (elements.inspectorOpenFileBtn) {
    elements.inspectorOpenFileBtn.style.display = 'none';
  }

  const count = state.selectedPhotoIds.size;
  elements.batchCountBadge.textContent = count;

  // 選択された写真オブジェクト一覧を取得（スタック展開メンバー等も含めて解決）
  const selectedPhotos = Array.from(state.selectedPhotoIds)
    .map(id => (typeof findPhotoByIdAnywhere === 'function' ? findPhotoByIdAnywhere(id) : null) || state.photos.find(p => p.id === id))
    .filter(Boolean);

  // ミニサムネイルのフィルムストリップ
  elements.batchThumbnailsStrip.innerHTML = '';
  selectedPhotos.slice(0, 12).forEach(photo => {
    const item = document.createElement('div');
    item.className = 'batch-thumb-item';
    item.title = photo.file_name;
    item.innerHTML = `<img src="${getThumbnailUrl(photo)}" alt="" loading="lazy">`;
    elements.batchThumbnailsStrip.appendChild(item);
  });
  if (selectedPhotos.length > 12) {
    const more = document.createElement('div');
    more.className = 'batch-thumb-item';
    more.style.display = 'flex';
    more.style.alignItems = 'center';
    more.style.justifyContent = 'center';
    more.style.fontSize = '0.72rem';
    more.style.color = 'var(--text-muted)';
    more.textContent = `+${selectedPhotos.length - 12}`;
    elements.batchThumbnailsStrip.appendChild(more);
  }

  // 一括評価ボタン（スタック画像が含まれる場合はグレーアウトして変更不可にする）
  if (elements.batchRateButtons) {
    const hasStacked = typeof window.doesSelectionContainStackedCard === 'function'
      ? window.doesSelectionContainStackedCard()
      : false;
    elements.batchRateButtons.querySelectorAll('button').forEach(btn => {
      btn.disabled = hasStacked;
      btn.classList.toggle('disabled', hasStacked);
      if (hasStacked) {
        btn.title = 'スタック画像は変更できません';
      } else {
        const rv = parseInt(btn.dataset.rating, 10);
        btn.title = rv === 2 ? '優 (1)' : rv === 1 ? '良 (2)' : rv === 0 ? '可 (0 / 4)' : '棄 (3 / X)';
      }
      btn.onclick = async () => {
        if (hasStacked) return;
        const rate = parseInt(btn.dataset.rating, 10);
        await batchRateSelection(rate);
      };
    });
  }

  // 一括カラーパレット
  if (elements.batchColorGrid) {
    renderInspectorColorPalette(elements.batchColorGrid, null, true);
  }

  // クイックタグツリー (AIタグおよびカラータグは除外)
  if (elements.batchQuickTree) {
    renderInspectorQuickTree(elements.batchQuickTree, async (chosenTag) => {
      await batchToggleTag(chosenTag, true);
    });
  }

  // 選択中の全写真に付いているタグの集計（全選択写真に共通のタグのみ × で一括削除可能）
  const commonTagsListEl = elements.batchCommonTagsList || document.getElementById('batchCommonTagsList');
  if (commonTagsListEl) {
    commonTagsListEl.innerHTML = '';
    const totalSelCount = selectedPhotos.length || count;
    const fullTagCounts = new Map();
    const leafUnion = new Set();

    selectedPhotos.forEach(p => {
      const fullSet = new Set(p.tags || []);
      fullSet.forEach(t => {
        fullTagCounts.set(t, (fullTagCounts.get(t) || 0) + 1);
      });
      getLeafTags(p.tags || []).forEach(t => leafUnion.add(t));
    });

    // 全写真に共通する階層タグのうち、より深い共通子孫が存在しないものを共通バッジ候補に追加
    const allFullTags = Array.from(fullTagCounts.keys());
    const displayTags = new Set(leafUnion);
    allFullTags.forEach(t => {
      if (fullTagCounts.get(t) === totalSelCount) {
        const hasCommonDescendant = allFullTags.some(
          d => d !== t && d.startsWith(t + '/') && fullTagCounts.get(d) === totalSelCount
        );
        if (!hasCommonDescendant) {
          displayTags.add(t);
        } else {
          displayTags.delete(t);
        }
      }
    });

    const sortedEntries = Array.from(displayTags)
      .map(tag => ({ tag, cnt: fullTagCounts.get(tag) || 0 }))
      .filter(entry => entry.cnt > 0)
      .sort((a, b) => {
        const aCommon = a.cnt === totalSelCount ? 1 : 0;
        const bCommon = b.cnt === totalSelCount ? 1 : 0;
        if (aCommon !== bCommon) return bCommon - aCommon;
        if (b.cnt !== a.cnt) return b.cnt - a.cnt;
        return String(a.tag).localeCompare(String(b.tag), 'ja', { numeric: true });
      });

    if (sortedEntries.length === 0) {
      commonTagsListEl.innerHTML = '<span class="empty-hint" style="font-size:0.75rem;">タグ付きの写真はありません</span>';
    } else {
      sortedEntries.forEach(({ tag, cnt }) => {
        const isCommon = (totalSelCount > 0 && cnt === totalSelCount);
        const chip = document.createElement('div');
        chip.className = `inspector-tag-chip batch-tag-chip ${isCommon ? 'is-common' : 'is-partial'}`;
        chip.title = isCommon
          ? `選択中の全写真(${totalSelCount}枚)に共通のタグです。× をクリックで一括削除`
          : `一部の写真(${cnt}/${totalSelCount}枚)のみに付与されているタグです（共通タグのみ一括削除できます）`;

        const colorConf = COLOR_TAG_MAP[tag];
        const iconOrDot = colorConf
          ? `<span class="tag-color-dot" style="background:${colorConf.color}; margin-right:4px;"></span>`
          : '';
        const delBtnHtml = isCommon
          ? `<span class="inspector-tag-del" title="選択した全写真から一括削除">&times;</span>`
          : '';

        chip.innerHTML = `
          <span style="display:inline-flex; align-items:center;">${iconOrDot}${escapeHtml(tag)} <small style="opacity:0.72; margin-left:4px;">(${cnt}/${totalSelCount})</small></span>
          ${delBtnHtml}
        `;

        if (isCommon) {
          const delEl = chip.querySelector('.inspector-tag-del');
          if (delEl) {
            delEl.addEventListener('click', async (e) => {
              e.stopPropagation();
              chip.style.opacity = '0.35';
              chip.style.pointerEvents = 'none';
              await batchToggleTag(tag, false, { keepSelection: true });
            });
          }
        }

        commonTagsListEl.appendChild(chip);
      });
    }
  }

  // 一括書き出し ＆ Loomeへ複製ボタン
  const batchTakeoutBtn = document.getElementById('batchTakeoutBtn');
  if (batchTakeoutBtn) {
    batchTakeoutBtn.onclick = (e) => {
      e.stopPropagation();
      if (typeof window.openSmartTakeoutModal === 'function') {
        window.openSmartTakeoutModal(Array.from(state.selectedPhotoIds || []));
      }
    };
  }
  const batchCopyToLoomeBtn = document.getElementById('batchCopyToLoomeBtn');
  if (batchCopyToLoomeBtn) {
    batchCopyToLoomeBtn.onclick = async (e) => {
      e.stopPropagation();
      const ids = Array.from(state.selectedPhotoIds || []);
      if (typeof window.openLoomePickerModal === 'function') {
        await window.openLoomePickerModal({ mode: 'import', photoIds: ids });
      } else if (typeof window.importPhotosToStorage === 'function') {
        await window.importPhotosToStorage(ids, '', 'Loome');
      }
    };
  }
}

/**
 * 単一インスペクタ内のタグチップ一覧を描画
 */
function renderInspectorTagChips(photo) {
  const tagListEl = elements.inspectorTagList || document.getElementById('inspectorTagList');
  if (!tagListEl || !photo) return;
  tagListEl.innerHTML = '';
  // 通常タグ・AIタグに加え、付与済みの色タグも色ドット・AIバッジ・昇格ボタン付きで一覧表示
  const leafTags = getLeafTags(photo.tags || []);
  if (elements.inspectorTagCount) {
    elements.inspectorTagCount.textContent = `${leafTags.length}個`;
  }

  const detailsMap = {};
  if (photo.tag_details) {
    photo.tag_details.forEach(d => { detailsMap[d.tag] = d; });
  }

  if (leafTags.length === 0) {
    tagListEl.innerHTML = '<span class="empty-hint" style="font-size:0.75rem;">タグなし</span>';
    return;
  }

  leafTags.forEach(tag => {
    const detail = detailsMap[tag];
    const isAi = detail && detail.source === 'ai';
    const confidence = detail && detail.confidence ? Math.round(detail.confidence * 100) : null;

    const chip = document.createElement('div');
    chip.className = `inspector-tag-chip${isAi ? ' ai-tag' : ''}`;

    const colorConf = COLOR_TAG_MAP[tag];
    const colorDot = colorConf ? `<span class="tag-color-dot" style="background:${colorConf.color};"></span>` : '';
    const icon = isAi ? '<span class="ai-tag-pill-badge">AI</span> ' : '';
    const confSpan = (isAi && confidence) ? `<span class="ai-confidence-label">${confidence}%</span>` : '';
    const promoteBtn = isAi ? `<button type="button" class="promote-chip-btn" title="手動タグとして確定（昇格）">✓</button>` : '';

    chip.innerHTML = `
      <span style="display:inline-flex; align-items:center; gap:4px;">${colorDot}${icon}${escapeHtml(tag)}${confSpan}</span>
      <div style="display:inline-flex; align-items:center; gap:2px;">
        ${promoteBtn}
        <span class="inspector-tag-del" title="タグを削除">&times;</span>
      </div>
    `;

    if (isAi) {
      const pBtn = chip.querySelector('.promote-chip-btn');
      if (pBtn) {
        pBtn.addEventListener('click', async (e) => {
          e.stopPropagation();
          await promoteTagForPhoto(photo.id, tag);
        });
      }
    }

    chip.querySelector('.inspector-tag-del').addEventListener('click', async (e) => {
      e.stopPropagation();
      await removeTagFromPhoto(photo.id, tag, chip, photo);
    });
    tagListEl.appendChild(chip);
  });
}

/**
 * インスペクタ内の手動タグツリーを共通描画 (折りたたみ・階層ツリー構造、各親フォルダ末尾およびルート最下段にインライン新規追加フォーム内蔵)
 */
function renderInspectorQuickTree(container, onSelect) {
  if (!container) return;
  container.innerHTML = '';

  // 展開状態キャッシュの初期化
  if (!state.inspectorQuickTreeExpandedPaths) {
    state.inspectorQuickTreeExpandedPaths = new Set();
  }

  // 手動タグのみ抽出し、カラーパレットに属する色タグも除外（TetheractCore.TreeBuilder 共通処理）
  const tb = window.TetheractCore && window.TetheractCore.TreeBuilder;
  const manualTags = (tb && typeof tb.filterTagsForPcTree === 'function')
    ? tb.filterTagsForPcTree(state.availableTags || [], {
        sourceFilter: 'manual_only',
        colorTagMap: typeof COLOR_TAG_MAP !== 'undefined' ? COLOR_TAG_MAP : null,
      })
    : (state.availableTags || []).filter(t => {
        const isAi = t.source === 'ai';
        const isColor = (t.tag || t.name) in COLOR_TAG_MAP;
        return !isAi && !isColor;
      });

  function appendInlineAddRow(targetEl, parentFullPath = '', parentDisplayName = '', indent = 0, options = {}) {
    const isRoot = !parentFullPath;
    const onCancel = typeof options.onCancel === 'function' ? options.onCancel : null;
    const addRow = document.createElement('div');
    addRow.className = `inspector-tree-inline-add${isRoot ? ' is-root' : ''}`;
    addRow.style.paddingLeft = `${indent * 12 + 6}px`;

    const placeholderText = parentFullPath
      ? `${parentDisplayName} の子タグ...`
      : '新しいタグ名を入力...';
    const titleText = parentFullPath
      ? `「${parentFullPath}/...」の子タグを作成して付与 (Escで閉じる)`
      : '新しいタグを作成して付与 (親/子 も可)';

    addRow.innerHTML = `
      <div class="inspector-tree-inline-left">
        <span class="tree-toggle-spacer"></span>
        <input type="text" class="inspector-tree-inline-input" placeholder="${escapeHtml(placeholderText)}" autocomplete="off" title="${escapeHtml(titleText)}">
      </div>
      <button type="button" class="apply-badge inspector-tree-inline-btn" title="${escapeHtml(titleText)}">+追加</button>
    `;

    const inputEl = addRow.querySelector('.inspector-tree-inline-input');
    const btnEl = addRow.querySelector('.inspector-tree-inline-btn');

    let isSubmitting = false;
    const submitInlineTag = () => {
      if (!inputEl || isSubmitting) return;
      const cleanVal = inputEl.value.replace(/^\/+|\/+$/g, '').trim();
      if (!cleanVal) {
        if (!isRoot && onCancel) onCancel();
        return;
      }
      isSubmitting = true;
      const fullTag = parentFullPath ? `${parentFullPath}/${cleanVal}` : cleanVal;

      // 追加したタグの親階層をすべて展開状態キャッシュに登録し、再描画後も開いたままにする
      const parts = fullTag.split('/');
      if (parts.length > 1) {
        let cur = '';
        for (let i = 0; i < parts.length - 1; i++) {
          cur = cur ? `${cur}/${parts[i]}` : parts[i];
          state.inspectorQuickTreeExpandedPaths.add(cur);
        }
      }

      inputEl.value = '';
      onSelect(fullTag);
    };

    addRow.addEventListener('click', (e) => e.stopPropagation());
    if (btnEl) {
      btnEl.addEventListener('mousedown', (e) => {
        // blurによる自動クローズより先にクリックが成立するよう保護
        e.stopPropagation();
      });
      btnEl.addEventListener('click', (e) => {
        e.stopPropagation();
        submitInlineTag();
      });
    }
    if (inputEl) {
      inputEl.addEventListener('keydown', (e) => {
        e.stopPropagation();
        if (e.key === 'Enter') {
          e.preventDefault();
          submitInlineTag();
        } else if (e.key === 'Escape' && !isRoot && onCancel) {
          e.preventDefault();
          onCancel();
        }
      });
      if (!isRoot && onCancel) {
        inputEl.addEventListener('blur', () => {
          setTimeout(() => {
            if (isSubmitting || ! addRow.isConnected) return;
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

  // 右インスペクタ専用「名前順 ⇄ 枚数順」トグルボタンの状態同期＆イベントバインド
  document.querySelectorAll('.inspector-tag-sort-toggle-btn').forEach(btn => {
    const isCount = Boolean(state.inspectorTagSortByCount);
    btn.classList.toggle('active', isCount);
    btn.setAttribute('aria-pressed', isCount ? 'true' : 'false');
    btn.textContent = isCount ? '枚数順' : '名前順';
    if (!btn.dataset.bound) {
      btn.dataset.bound = 'true';
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        state.inspectorTagSortByCount = !state.inspectorTagSortByCount;
        localStorage.setItem('pm_inspector_tag_sort_by_count', state.inspectorTagSortByCount ? 'true' : 'false');
        if (state.selectedPhotoIds && state.selectedPhotoIds.size > 1 && typeof showBatchInspector === 'function') {
          showBatchInspector();
        } else if (state.activeInspectorPhotoId && typeof showSingleInspector === 'function') {
          const p = typeof findPhotoByIdAnywhere === 'function'
            ? findPhotoByIdAnywhere(state.activeInspectorPhotoId)
            : state.photos.find(x => x.id === state.activeInspectorPhotoId);
          if (p) showSingleInspector(p);
        }
        if (typeof showToast === 'function') {
          showToast(
            state.inspectorTagSortByCount
              ? '右インスペクタのタグを「枚数順」に切り替えました'
              : '右インスペクタのタグを「名前順（自然順）」に切り替えました',
            'info',
            1800
          );
        }
      });
    }
  });

  // 「⚙️ ツリー編集」ショートカットボタンのイベントバインド
  document.querySelectorAll('.inspector-open-tag-editor-btn').forEach(btn => {
    if (!btn.dataset.bound) {
      btn.dataset.bound = 'true';
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        if (typeof window.openSettingsModal === 'function') {
          window.openSettingsModal('tags');
        } else if (elements.folderDbMaintenanceBtn) {
          elements.folderDbMaintenanceBtn.click();
        }
      });
    }
  });

  if (manualTags.length === 0) {
    const emptyEl = document.createElement('div');
    emptyEl.className = 'empty-hint';
    emptyEl.style.cssText = 'font-size:0.75rem; padding:6px 6px 4px 6px;';
    emptyEl.textContent = '手動タグはありません';
    container.appendChild(emptyEl);
    appendInlineAddRow(container, '', '', 0);
    return;
  }

  const treeRoot = typeof buildTagTree === 'function'
    ? buildTagTree(manualTags, { sortByCount: Boolean(state.inspectorTagSortByCount) })
    : (tb && typeof tb.buildTagTreeMap === 'function'
        ? tb.buildTagTreeMap(manualTags, { sortByCount: Boolean(state.inspectorTagSortByCount) })
        : { children: new Map() });

  // 単一表示時・一括表示時それぞれで「既に付与済み（一括時は全選択写真に共通）」のタグ集合を算出
  const isBatchQuickMode = Boolean(state.selectedPhotoIds && state.selectedPhotoIds.size > 1);
  const activeSinglePhoto = !isBatchQuickMode && state.activeInspectorPhotoId
    ? (typeof findPhotoByIdAnywhere === 'function'
        ? findPhotoByIdAnywhere(state.activeInspectorPhotoId)
        : state.photos.find(p => p.id === state.activeInspectorPhotoId))
    : null;
  let assignedTagsSet = new Set((activeSinglePhoto && Array.isArray(activeSinglePhoto.tags)) ? activeSinglePhoto.tags : []);
  if (isBatchQuickMode) {
    const selPhotos = [];
    state.selectedPhotoIds.forEach(pid => {
      const p = typeof findPhotoByIdAnywhere === 'function'
        ? findPhotoByIdAnywhere(pid)
        : state.photos.find(x => x.id === pid);
      if (p) selPhotos.push(p);
    });
    if (selPhotos.length > 0) {
      const firstSet = new Set(selPhotos[0].tags || []);
      for (let i = 1; i < selPhotos.length; i++) {
        const curSet = new Set(selPhotos[i].tags || []);
        for (const t of firstSet) {
          if (!curSet.has(t)) firstSet.delete(t);
        }
      }
      assignedTagsSet = firstSet;
    }
  }

  const handleToggleQuickTag = (tagPath, currentlyAssigned) => {
    if (isBatchQuickMode && typeof batchToggleTag === 'function') {
      batchToggleTag(tagPath, !currentlyAssigned, { keepSelection: true });
      return;
    }
    if (!isBatchQuickMode && currentlyAssigned && activeSinglePhoto && typeof removeTagFromPhoto === 'function') {
      removeTagFromPhoto(activeSinglePhoto.id, tagPath, null, activeSinglePhoto);
      return;
    }
    onSelect(tagPath);
  };

  function appendTreeItems(parentNode, targetEl, indent = 0) {
    parentNode.children.forEach(node => {
      const nodeWrapper = document.createElement('div');
      nodeWrapper.className = 'inspector-tree-node';

      const hasChildren = node.children.size > 0;
      const isExpanded = state.inspectorQuickTreeExpandedPaths.has(node.fullPath);
      const isAssigned = assignedTagsSet.has(node.fullPath);

      const item = document.createElement('div');
      item.className = `inspector-tree-item${isAssigned ? ' is-assigned-row' : ''}`;
      item.style.paddingLeft = `${indent * 12 + 6}px`;

      // 展開矢印またはスペーサー (親フォルダはデフォルト閉)
      let toggleBtnHtml = '<span class="tree-toggle-spacer"></span>';
      if (hasChildren) {
        toggleBtnHtml = `<span class="tree-toggle-btn ${isExpanded ? '' : 'collapsed'}" title="${isExpanded ? '折りたたむ' : '展開する'}">▼</span>`;
      }
      const icon = '';
      const countText = node.count != null ? `<span class="inspector-tree-count" title="付与されている写真枚数">${node.count}</span>` : '';
      const badgeText = isAssigned ? '✓付与済' : '+追加';
      const badgeTitle = isAssigned
        ? `クリックで「${escapeHtml(node.fullPath)}」を解除`
        : `「${escapeHtml(node.fullPath)}」を写真に付与`;

      item.innerHTML = `
        <div class="inspector-tree-item-left">
          ${toggleBtnHtml}
          <span style="flex-shrink:0;">${icon}</span>
          <span class="inspector-tree-name" title="${escapeHtml(node.fullPath)}">${escapeHtml(node.name)}</span>
          ${countText}
        </div>
        <div class="inspector-tree-item-actions">
          <button type="button" class="inspector-tag-edit-btn inspector-tag-subadd-btn" title="「${escapeHtml(node.name)}」の子タグを作成">+子</button>
          <span class="apply-badge${isAssigned ? ' is-assigned' : ''}" title="${badgeTitle}">${badgeText}</span>
        </div>
      `;

      nodeWrapper.appendChild(item);

      // 子ノードコンテナ（普段は子タグ入力欄を出さず、「+子」クリック時のみオンデマンド表示）
      let childrenContainer = document.createElement('div');
      childrenContainer.className = `inspector-tree-children${(hasChildren && isExpanded) ? '' : ' hidden'}`;
      if (hasChildren) {
        appendTreeItems(node, childrenContainer, indent + 1);
      }
      nodeWrapper.appendChild(childrenContainer);

      // アクションボタン群のイベント設定
      const subAddBtn = item.querySelector('.inspector-tag-subadd-btn');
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
                state.inspectorQuickTreeExpandedPaths.delete(node.fullPath);
              }
              return;
            }
            if (existingInput) existingInput.focus();
            return;
          }

          childrenContainer.classList.remove('hidden');
          state.inspectorQuickTreeExpandedPaths.add(node.fullPath);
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
              state.inspectorQuickTreeExpandedPaths.delete(node.fullPath);
            }
          };

          const { inputEl: subInput } = appendInlineAddRow(
            childrenContainer,
            node.fullPath,
            node.name,
            indent + 1,
            { onCancel: closeSubAdd }
          );
          if (subInput) setTimeout(() => subInput.focus(), 30);
        });
      }

      const applyBadge = item.querySelector('.apply-badge');
      if (applyBadge) {
        applyBadge.addEventListener('click', (e) => {
          e.stopPropagation();
          handleToggleQuickTag(node.fullPath, isAssigned);
        });
      }

      // 行クリック時の動作（親ノードの展開・折りたたみのみ。タグ付与は右端の「+追加」ボタン明示クリック時のみ実行）
      if (hasChildren) {
        item.addEventListener('click', (e) => {
          if (e.target.closest('.inspector-tree-item-actions') || e.target.closest('.tag-rename-input')) return;
          e.stopPropagation();
          const toggleBtn = item.querySelector('.tree-toggle-btn');
          const nowCollapsed = toggleBtn ? toggleBtn.classList.toggle('collapsed') : false;
          if (nowCollapsed) {
            state.inspectorQuickTreeExpandedPaths.delete(node.fullPath);
          } else {
            state.inspectorQuickTreeExpandedPaths.add(node.fullPath);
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

  const pinnedTags = manualTags.filter(t => Boolean(t.is_pinned));
  if (pinnedTags.length > 0) {
    const pinBar = document.createElement('div');
    pinBar.className = 'inspector-pinned-tags-bar';
    pinBar.style.cssText = 'display:flex; flex-wrap:wrap; gap:4px; padding:4px 6px 6px 6px; margin-bottom:4px; border-bottom:1px dashed var(--border-color);';
    pinnedTags.forEach(pt => {
      const fullTag = pt.tag || pt.name;
      const leaf = fullTag.split('/').pop();
      const label = (pt.short_name && pt.short_name.trim()) ? pt.short_name.trim() : leaf;
      const isAssigned = assignedTagsSet.has(fullTag);
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `inspector-pinned-tag-chip${isAssigned ? ' is-assigned' : ''}`;
      btn.title = `${fullTag}${isAssigned ? ' (クリックで解除)' : ' (クリックで付与)'}`;
      btn.style.cssText = isAssigned
        ? 'font-size:0.72rem; padding:2px 7px; border-radius:999px; border:1px solid rgba(16,185,129,0.5); background:rgba(16,185,129,0.14); color:#10b981; cursor:pointer;'
        : 'font-size:0.72rem; padding:2px 7px; border-radius:999px; border:1px solid rgba(245,158,11,0.4); background:rgba(245,158,11,0.1); color:var(--text-primary); cursor:pointer;';
      btn.textContent = `${isAssigned ? '✓ ' : '★ '}${label}`;
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        handleToggleQuickTag(fullTag, isAssigned);
      });
      pinBar.appendChild(btn);
    });
    container.appendChild(pinBar);
  }

  appendTreeItems(treeRoot, container, 0);
  // ツリー全体の最下段にルート新規タグ追加フォームを配置
  appendInlineAddRow(container, '', '', 0);
}

/**
 * インスペクタ内のカラーパレット（色合い独立セクション）を描画
 * - 12色カラータイルで複数選択トグル可能 (一枚の画像に複数の色合いを自由に付与/解除)
 */
function renderInspectorColorPalette(container, photo = null, isBatch = false) {
  if (!container) return;
  container.innerHTML = '';

  const colorTagNames = Object.keys(COLOR_TAG_MAP);

  // 複数選択（バッチ）時の集計
  let batchActiveCounts = new Map();
  let totalSelected = 0;
  if (isBatch && state.selectedPhotoIds.size > 0) {
    totalSelected = state.selectedPhotoIds.size;
    const selectedPhotos = state.photos.filter(p => state.selectedPhotoIds.has(p.id));
    selectedPhotos.forEach(p => {
      if (p.tags) {
        colorTagNames.forEach(cName => {
          if (p.tags.includes(cName)) {
            batchActiveCounts.set(cName, (batchActiveCounts.get(cName) || 0) + 1);
          }
        });
      }
    });
  }

  colorTagNames.forEach(colorName => {
    const conf = COLOR_TAG_MAP[colorName];
    const chip = document.createElement('div');
    chip.className = 'inspector-color-chip';

    chip.style.background = conf.bg;
    chip.style.borderColor = conf.border;
    chip.style.color = conf.text;
    if (conf.shadow) {
      chip.style.textShadow = '0 1px 2px rgba(0, 0, 0, 0.6)';
    }

    let isActive = false;
    let isIndeterminate = false;

    if (!isBatch && photo) {
      isActive = !!(photo.tags && photo.tags.includes(colorName));
    } else if (isBatch && totalSelected > 0) {
      const count = batchActiveCounts.get(colorName) || 0;
      if (count === totalSelected) {
        isActive = true;
      } else if (count > 0) {
        isIndeterminate = true;
      }
    }

    if (isActive) {
      chip.classList.add('active');
    } else if (isIndeterminate) {
      chip.classList.add('indeterminate');
    }

    const checkIcon = isActive ? '<span class="inspector-color-chip-check">✓</span>' : (isIndeterminate ? '<span class="inspector-color-chip-check">-</span>' : '');
    chip.innerHTML = `${checkIcon}<span class="inspector-color-chip-label">${escapeHtml(conf.label || colorName)}</span>`;

    chip.setAttribute('title', isBatch
      ? `${colorName}\nクリック: 選択中写真(${totalSelected}枚)に一括${isActive ? '解除' : '付与'}`
      : `${colorName}\nクリックでこの写真に${isActive ? '解除' : '付与'}`);

    chip.addEventListener('click', async (e) => {
      e.stopPropagation();
      if (!isBatch && photo) {
        // 単一写真: トグル操作
        if (isActive) {
          await removeTagFromPhoto(photo.id, colorName, null, photo);
        } else {
          await addTagToPhoto(photo.id, colorName, photo);
        }
      } else if (isBatch) {
        // バッチ写真: 一括トグル操作
        const shouldAdd = !isActive;
        await batchToggleTag(colorName, shouldAdd);
      }
    });

    container.appendChild(chip);
  });

  // アクティブ色数バッジの更新 (単一・一括)
  if (!isBatch) {
    if (elements.inspectorColorActiveCount) {
      const activeCount = photo && photo.tags ? colorTagNames.filter(c => photo.tags.includes(c)).length : 0;
      elements.inspectorColorActiveCount.textContent = activeCount > 0 ? `${activeCount}色` : '';
    }
  } else {
    if (elements.batchColorActiveCount) {
      let activeCount = 0;
      batchActiveCounts.forEach((c) => { if (c > 0) activeCount++; });
      elements.batchColorActiveCount.textContent = activeCount > 0 ? `${activeCount}色` : '';
    }
  }
}

/**
 * 単一写真にタグを追加 (即時DOM反映 ＆ キャッシュ即時同期)
 */
/**
 * 対象写真と同一スタック（親カード・メンバー・ライトボックス展開参照）の全インスタンスを収集する
 */
function collectPhotoAndStackInstances(photoId, photoObj = null) {
  const numId = Number(photoId);
  const seen = new Set();
  const instances = [];
  const cardPhotoIds = new Set();
  if (numId) cardPhotoIds.add(numId);

  const pushInst = (obj) => {
    if (obj && !seen.has(obj)) {
      seen.add(obj);
      instances.push(obj);
      if (obj.id) cardPhotoIds.add(Number(obj.id));
    }
  };

  const basePhoto = photoObj || (typeof findPhotoByIdAnywhere === 'function' ? findPhotoByIdAnywhere(numId) : state.photos.find(p => p.id === numId));
  if (basePhoto) pushInst(basePhoto);

  if (typeof findAllPhotoInstancesById === 'function') {
    findAllPhotoInstancesById(numId).forEach(pushInst);
  }
  if (_inspectorCurrentPhoto && _inspectorCurrentPhoto.id === numId) {
    pushInst(_inspectorCurrentPhoto);
  }

  const stackGroupId = basePhoto && basePhoto.stack_group_id ? basePhoto.stack_group_id : null;
  const mayBeInAnyStack = Boolean(
    stackGroupId ||
    (basePhoto && (basePhoto.stack_id || (Array.isArray(basePhoto.stack_photos) && basePhoto.stack_photos.length > 0))) ||
    (state.stackPhotoById && state.stackPhotoById.has(numId))
  );
  if (mayBeInAnyStack && Array.isArray(state.photos)) {
    for (const top of state.photos) {
      if (!top) continue;
      const topHasMember = Array.isArray(top.stack_photos) && top.stack_photos.some(sp => sp && sp.id === numId);
      const sameStackGroup = Boolean(stackGroupId && top.stack_group_id === stackGroupId);
      if (top.id === numId || topHasMember || sameStackGroup) {
        pushInst(top);
        if (Array.isArray(top.stack_photos)) {
          top.stack_photos.forEach(pushInst);
        }
      }
    }
  }
  if (Array.isArray(state.currentLightboxStackPhotos)) {
    state.currentLightboxStackPhotos.forEach(sp => {
      if (sp && (sp.id === numId || (stackGroupId && sp.stack_group_id === stackGroupId))) {
        pushInst(sp);
      }
    });
  }
  return { photo: basePhoto, instances, cardPhotoIds: Array.from(cardPhotoIds) };
}
window.collectPhotoAndStackInstances = collectPhotoAndStackInstances;

async function addTagToPhoto(photoId, tag, photoObj = null) {
  if (!tag || !tag.trim()) return;
  const tagName = tag.trim();
  const parts = tagName.split('/').map(p => p.trim()).filter(Boolean);
  const allExpandedTags = parts.map((_, idx) => parts.slice(0, idx + 1).join('/'));

  const { photo, instances, cardPhotoIds } = collectPhotoAndStackInstances(photoId, photoObj);

  instances.forEach(inst => {
    if (!inst.tags) inst.tags = [];
    if (!inst.tag_details) inst.tag_details = [];
    allExpandedTags.forEach(tPath => {
      if (!inst.tags.includes(tPath)) {
        inst.tags.push(tPath);
      }
      if (!inst.tag_details.some(d => d.tag === tPath)) {
        inst.tag_details.push({ tag: tPath, source: 'manual', confidence: 1.0 });
      }
    });
  });

  // 新規タグ・親階層タグが availableTags に未登録なら即時追加してツリーにも反映
  if (Array.isArray(state.availableTags)) {
    allExpandedTags.forEach(curPath => {
      if (!state.availableTags.some(item => item.tag === curPath)) {
        state.availableTags.push({ tag: curPath, count: 1, source: 'manual' });
      }
    });
  }

  // インスペクタのタグ一覧・カラーパレット・クイックツリーを即時更新
  if (photo && state.activeInspectorPhotoId === photoId) {
    renderInspectorTagChips(photo);
    if (elements.inspectorColorGrid) {
      renderInspectorColorPalette(elements.inspectorColorGrid, photo, false);
    }
    if (elements.inspectorQuickTree) {
      renderInspectorQuickTree(elements.inspectorQuickTree, (tName) => {
        addTagToPhoto(photoId, tName, photo);
      });
    }
  }

  // ライトボックス側も同期（スタック展開メンバーも考慮）
  const curLight = typeof getCurrentLightboxPhoto === 'function' ? getCurrentLightboxPhoto() : state.photos[state.currentPhotoIndex];
  if (curLight && (curLight.id === photoId || instances.includes(curLight))) {
    renderLightboxTags(curLight);
  }
  if (typeof updateCardTagsDirectly === 'function') {
    cardPhotoIds.forEach(cid => updateCardTagsDirectly(cid));
  }

  try {
    const res = await fetch(`/api/photo/${photoId}/tags`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tag: tagName }),
    });
    if (!res.ok) throw new Error('タグの追加に失敗しました');

    state.activeInspectorPhotoId = photoId;
    const isSingleSelectedTarget = state.selectedPhotoIds.size === 1 && state.selectedPhotoIds.has(photoId);
    if (state.currentPhotoIndex < 0 && state.selectedPhotoIds.size > 0 && !isSingleSelectedTarget && typeof clearSelection === 'function') {
      clearSelection();
    }
    await fetchTags();
    if (typeof syncGridCardAfterSingleTagChange === 'function') {
      await syncGridCardAfterSingleTagChange(photoId);
    } else if (state.untaggedOnly || (state.tagFilters && state.tagFilters.size > 0)) {
      await fetchPhotos();
    }
  } catch (err) {
    console.error('タグ追加エラー:', err);
    if (typeof showToast === 'function') showToast('エラー: ' + err.message, 'error');
  }
}

/**
 * 選択中写真に一括でタグを追加または削除する (カラーパレット一括操作・クイックツリー・新規タグ用)
 * 全件再取得せずローカル状態とカードDOMを部分更新し、フィルタ不一致カードのみインプレース除去する
 */
async function batchToggleTag(tagName, shouldAdd, options = {}) {
  if (state.selectedPhotoIds.size === 0 || !tagName) return;
  const keepSelection = Boolean(options && options.keepSelection);
  const cleanTagName = tagName.trim();
  if (!cleanTagName) return;
  const parts = cleanTagName.split('/').map(p => p.trim()).filter(Boolean);
  const allExpandedTags = parts.map((_, idx) => parts.slice(0, idx + 1).join('/'));
  const normalizedTag = parts.join('/');
  if (!normalizedTag) return;
  const photoIds = Array.from(state.selectedPhotoIds);

  // Optimistic UI: キャッシュのタグを即時更新（階層タグ時は祖先展開・削除時は子孫も除去、スタックメンバー含む全インスタンス同期）
  const allInstances = [];
  const seenInst = new Set();
  const allCardPhotoIds = new Set();

  photoIds.forEach(id => {
    const { instances, cardPhotoIds } = collectPhotoAndStackInstances(id);
    instances.forEach(inst => {
      if (inst && !seenInst.has(inst)) {
        seenInst.add(inst);
        allInstances.push(inst);
      }
    });
    cardPhotoIds.forEach(cid => allCardPhotoIds.add(cid));
  });

  allInstances.forEach(inst => {
    if (shouldAdd) {
      if (!inst.tags) inst.tags = [];
      if (!inst.tag_details) inst.tag_details = [];
      allExpandedTags.forEach(tPath => {
        if (!inst.tags.includes(tPath)) inst.tags.push(tPath);
        if (!inst.tag_details.some(d => d.tag === tPath)) {
          inst.tag_details.push({ tag: tPath, source: 'manual', confidence: 1.0 });
        }
      });
    } else {
      if (inst.tags) {
        inst.tags = typeof pruneRemovedTagFromArray === 'function'
          ? pruneRemovedTagFromArray(inst.tags, normalizedTag)
          : inst.tags.filter(t => t !== normalizedTag && !t.startsWith(normalizedTag + '/'));
      }
      if (inst.tag_details) {
        inst.tag_details = typeof pruneRemovedTagDetailsFromArray === 'function'
          ? pruneRemovedTagDetailsFromArray(inst.tag_details, normalizedTag)
          : inst.tag_details.filter(d => d.tag !== normalizedTag && !d.tag.startsWith(normalizedTag + '/'));
      }
    }
  });

  if (shouldAdd && Array.isArray(state.availableTags)) {
    allExpandedTags.forEach(curPath => {
      if (!state.availableTags.some(item => item.tag === curPath)) {
        state.availableTags.push({ tag: curPath, count: photoIds.length, source: 'manual' });
      }
    });
  }

  if (typeof updateCardTagsDirectly === 'function') {
    allCardPhotoIds.forEach(cid => updateCardTagsDirectly(cid));
  }

  try {
    const res = await fetch('/api/photos/batch-tags', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        photo_ids: photoIds,
        tag: normalizedTag,
        action: shouldAdd ? 'add' : 'remove',
      }),
    });
    if (!res.ok) throw new Error('一括タグ処理に失敗しました');

    if (!keepSelection && typeof clearSelection === 'function') {
      clearSelection();
    }

    if (typeof syncGridCardsAfterTagChange === 'function') {
      await syncGridCardsAfterTagChange(photoIds, {
        forceAlign: true,
        scrollToNextWhenKept: !keepSelection,
      });
    }

    if (keepSelection) {
      const remainingIds = Array.from(state.selectedPhotoIds).filter(id =>
        typeof findPhotoByIdAnywhere === 'function'
          ? Boolean(findPhotoByIdAnywhere(id))
          : state.photos.some(p => p.id === id)
      );
      if (remainingIds.length === 0) {
        if (typeof clearSelection === 'function') clearSelection();
      } else {
        if (typeof updateCardSelectionClasses === 'function') updateCardSelectionClasses();
        if (typeof updateSelectionUI === 'function') updateSelectionUI();
      }
    }

    if (typeof updateViewHeader === 'function') {
      updateViewHeader();
    }
    if (typeof updateInspectorView === 'function') {
      updateInspectorView();
    }
    const curLight = typeof getCurrentLightboxPhoto === 'function'
      ? getCurrentLightboxPhoto()
      : (state.currentPhotoIndex >= 0 ? state.photos[state.currentPhotoIndex] : null);
    if (curLight && allInstances.includes(curLight) && typeof renderLightboxTags === 'function') {
      renderLightboxTags(curLight);
    }

    if ((keepSelection || (options && options.showSuccessToast)) && typeof showToast === 'function') {
      showToast(
        shouldAdd
          ? `${photoIds.length}枚の写真にタグ「${normalizedTag}」を追加しました`
          : `${photoIds.length}枚の写真からタグ「${normalizedTag}」を一括削除しました`,
        shouldAdd && options && options.showSuccessToast ? 'success' : 'info',
        2400
      );
    }

    await fetchTags();
  } catch (err) {
    console.error('一括タグ更新エラー:', err);
    if (typeof showToast === 'function') showToast('エラー: ' + err.message, 'error');
    await fetchTags();
  }
}
window.batchToggleTag = batchToggleTag;

/**
 * 単一写真からタグを削除 (即時DOM反映 ＆ キャッシュ即時同期)
 */
async function removeTagFromPhoto(photoId, tag, chipEl = null, photoObj = null) {
  // 1. 即時DOM反映 (Optimistic UI - クリックされた瞬間にチップを削除)
  if (chipEl) {
    chipEl.remove();
  }

  // 2. メモリ上キャッシュの即時同期（スタック親・メンバー含む関連インスタンスを正確に更新）
  const { photo, instances, cardPhotoIds } = collectPhotoAndStackInstances(photoId, photoObj);

  instances.forEach(inst => {
    if (inst.tags) {
      inst.tags = typeof pruneRemovedTagFromArray === 'function'
        ? pruneRemovedTagFromArray(inst.tags, tag)
        : inst.tags.filter(t => t !== tag && !t.startsWith(tag + '/'));
    }
    if (inst.tag_details) {
      inst.tag_details = typeof pruneRemovedTagDetailsFromArray === 'function'
        ? pruneRemovedTagDetailsFromArray(inst.tag_details, tag)
        : inst.tag_details.filter(d => d.tag !== tag && !d.tag.startsWith(tag + '/'));
    }
  });

  // インスペクタのタグチップ・カラーパレット・クイックツリー（✓付与済バッジ）を即時再描画
  if (photo && state.activeInspectorPhotoId === photoId) {
    renderInspectorTagChips(photo);
    if (elements.inspectorColorGrid) {
      renderInspectorColorPalette(elements.inspectorColorGrid, photo, false);
    }
    if (elements.inspectorQuickTree) {
      renderInspectorQuickTree(elements.inspectorQuickTree, (tName) => {
        addTagToPhoto(photoId, tName, photo);
      });
    }
  }

  // ライトボックスが開いている場合はライトボックス側も同期（スタック展開メンバーも考慮）
  const curLight = typeof getCurrentLightboxPhoto === 'function' ? getCurrentLightboxPhoto() : state.photos[state.currentPhotoIndex];
  if (curLight && (curLight.id === photoId || instances.includes(curLight))) {
    renderLightboxTags(curLight);
  }
  if (typeof updateCardTagsDirectly === 'function') {
    cardPhotoIds.forEach(cid => updateCardTagsDirectly(cid));
  }

  // 3. バックエンドAPI呼び出し
  try {
    const res = await fetch(`/api/photo/${photoId}/tags/${encodeURIComponent(tag)}`, {
      method: 'DELETE',
    });
    if (!res.ok) {
      // フォールバック: batch-tags API
      const fallbackRes = await fetch('/api/photos/batch-tags', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          photo_ids: [photoId],
          tag: tag,
          action: 'remove',
        }),
      });
      if (!fallbackRes.ok) throw new Error('タグ削除に失敗しました');
    }

    state.activeInspectorPhotoId = photoId;
    const isSingleSelectedTarget = state.selectedPhotoIds.size === 1 && state.selectedPhotoIds.has(photoId);
    if (state.currentPhotoIndex < 0 && state.selectedPhotoIds.size > 0 && !isSingleSelectedTarget && typeof clearSelection === 'function') {
      clearSelection();
    }

    // サイドバー・設定画面・クイックツリーのタグ件数を更新
    await fetchTags();

    // 現在のタグフィルタに不一致となった場合のみ一覧から除外（未フィルタ時は再描画不要）
    if (typeof syncGridCardAfterSingleTagChange === 'function') {
      await syncGridCardAfterSingleTagChange(photoId);
    } else if (state.untaggedOnly || (state.tagFilters && state.tagFilters.size > 0)) {
      await fetchPhotos();
    }
  } catch (err) {
    console.error('タグ削除エラー:', err);
    if (typeof showToast === 'function') showToast('エラー: ' + err.message, 'error');
    await Promise.all([fetchPhotos(), fetchTags()]);
  }
}

/**
 * フィルタ切り替え


/**
 * インスペクター関連イベントリスナーの登録
 */
function initInspectorEvents() {
  if (elements.toggleInspectorBtn) {
    elements.toggleInspectorBtn.addEventListener('click', () => toggleInspector());
  }

  // 単一インスペクタ: 上部クイックアクションバー（調整・波形・左回転・右回転・フォルダ/アプリで開く）
  const quickAdjustBtn = document.getElementById('inspectorQuickAdjustBtn');
  if (quickAdjustBtn) {
    quickAdjustBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const pid = state.activeInspectorPhotoId;
      const photo = pid
        ? (typeof findPhotoByIdAnywhere === 'function' ? findPhotoByIdAnywhere(pid) : state.photos.find(p => p.id === pid))
        : null;
      if (photo && typeof window.openImageAdjustModal === 'function') {
        window.openImageAdjustModal(photo);
      }
    });
  }
  const quickHistBtn = document.getElementById('inspectorQuickHistBtn');
  if (quickHistBtn) {
    quickHistBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (typeof window.toggleInspectorHistogram === 'function') {
        window.toggleInspectorHistogram();
      }
    });
  }
  const quickRotLeftBtn = document.getElementById('inspectorQuickRotateLeftBtn');
  if (quickRotLeftBtn) {
    quickRotLeftBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const pid = state.activeInspectorPhotoId;
      if (pid && typeof window.rotatePhotoQuick === 'function') {
        window.rotatePhotoQuick(pid, -90);
      }
    });
  }
  const quickRotRightBtn = document.getElementById('inspectorQuickRotateRightBtn');
  if (quickRotRightBtn) {
    quickRotRightBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const pid = state.activeInspectorPhotoId;
      if (pid && typeof window.rotatePhotoQuick === 'function') {
        window.rotatePhotoQuick(pid, 90);
      }
    });
  }

  // 単一インスペクタ: 新規タグ追加
  const executeInspectorNewTag = async () => {
    const val = elements.inspectorNewTagInput ? elements.inspectorNewTagInput.value.trim() : '';
    if (!val || !state.activeInspectorPhotoId) return;
    await addTagToPhoto(state.activeInspectorPhotoId, val);
    if (elements.inspectorNewTagInput) elements.inspectorNewTagInput.value = '';
  };

  if (elements.inspectorAddTagBtn) elements.inspectorAddTagBtn.addEventListener('click', executeInspectorNewTag);
  if (elements.inspectorNewTagInput) {
    elements.inspectorNewTagInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') executeInspectorNewTag();
    });
  }

  // 単一インスペクタ: 色合いパレットエキスパンダ開閉 (デフォルト閉じ v1.88)
  if (elements.inspectorColorHeader && elements.inspectorColorBody && elements.inspectorColorArrow) {
    elements.inspectorColorHeader.addEventListener('click', () => {
      const isHidden = elements.inspectorColorBody.style.display === 'none';
      elements.inspectorColorBody.style.display = isHidden ? 'block' : 'none';
      elements.inspectorColorArrow.textContent = isHidden ? '▼' : '▶';
      if (elements.inspectorColorPaletteBlock) {
        elements.inspectorColorPaletteBlock.classList.toggle('is-open', isHidden);
      }
    });
  }

  // 一括インスペクタ: 色合いパレットエキスパンダ開閉 (デフォルト閉じ v1.88)
  if (elements.batchColorHeader && elements.batchColorBody && elements.batchColorArrow) {
    elements.batchColorHeader.addEventListener('click', () => {
      const isHidden = elements.batchColorBody.style.display === 'none';
      elements.batchColorBody.style.display = isHidden ? 'block' : 'none';
      elements.batchColorArrow.textContent = isHidden ? '▼' : '▶';
      if (elements.batchColorPaletteBlock) {
        elements.batchColorPaletteBlock.classList.toggle('is-open', isHidden);
      }
    });
  }

  // 単一インスペクタ: AI自動タグ付けエキスパンダ開閉 (デフォルト閉じ)
  const aiHeader = elements.inspectorAiTagHeader || document.getElementById('inspectorAiTagHeader');
  const aiBody = elements.inspectorAiTagBody || document.getElementById('inspectorAiTagBody');
  const aiArrow = elements.inspectorAiTagArrow || document.getElementById('inspectorAiTagArrow');
  const aiBlock = elements.inspectorAiTagBlock || document.getElementById('inspectorAiTagBlock');

  if (aiHeader && aiBody && aiArrow) {
    aiHeader.addEventListener('click', () => {
      const isHidden = aiBody.style.display === 'none';
      aiBody.style.display = isHidden ? 'block' : 'none';
      aiArrow.textContent = isHidden ? '▼' : '▶';
      if (aiBlock) {
        aiBlock.classList.toggle('is-open', isHidden);
      }
    });
  }

  // 一括インスペクタ: 新規タグ追加
  const batchAddBtnEl = elements.batchAddTagBtn || document.getElementById('batchAddTagBtn');
  const batchNewTagInputEl = elements.batchNewTagInput || document.getElementById('batchNewTagInput');

  const executeBatchNewTag = async () => {
    const input = batchNewTagInputEl || document.getElementById('batchNewTagInput');
    const val = input ? input.value.trim() : '';
    if (!val || state.selectedPhotoIds.size === 0) return;
    if (input) input.value = '';
    await batchToggleTag(val, true);
  };

  if (batchAddBtnEl) batchAddBtnEl.addEventListener('click', executeBatchNewTag);
  if (batchNewTagInputEl) {
    batchNewTagInputEl.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') executeBatchNewTag();
    });
  }

  // 一括インスペクタ: 選択全解除
  if (elements.batchClearSelectionBtn) {
    elements.batchClearSelectionBtn.addEventListener('click', clearSelection);
  }

  // 詳細情報タブ: 重複写真の保存パスクリックイベント（パステキストリンクでフォルダを開く / 行クリックで写真切り替え）
  if (elements.inspectorPath) {
    elements.inspectorPath.addEventListener('click', (e) => {
      const link = e.target.closest('.multi-meta-link');
      if (link) {
        e.preventDefault();
        e.stopPropagation();
        const pid = parseInt(link.dataset.photoId, 10);
        const lidRaw = link.dataset.linkId;
        const lid = lidRaw ? parseInt(lidRaw, 10) : null;
        if (pid) openPhotoFolder(pid, Number.isFinite(lid) ? lid : null);
        return;
      }

      const item = e.target.closest('.multi-meta-item');
      if (item && !item.classList.contains('active')) {
        const pid = parseInt(item.dataset.photoId, 10);
        if (pid) {
          fetch(_buildPhotoDetailUrl(pid))
            .then(res => {
              if (!res.ok) throw new Error(`HTTP error ${res.status}`);
              return res.json();
            })
            .then(p => {
              if (p) {
                state.activeInspectorPhotoId = p.id;
                showSingleInspector(p);
              }
            })
            .catch(err => {
              console.error('写真切り替え失敗:', err);
              if (typeof showToast === 'function') showToast('写真情報の取得に失敗しました', 'warning');
            });
        }
      }
    });
  }

  // 詳細情報タブ: 重複写真の保存ボリュームクリックイベント（写真切り替え）
  if (elements.inspectorVolume) {
    elements.inspectorVolume.addEventListener('click', async (e) => {
      const filterBtn = e.target.closest('.inspector-vol-filter-btn');
      if (filterBtn) {
        e.preventDefault();
        e.stopPropagation();
        const vSerial = filterBtn.dataset.volumeSerial || '';
        const fTitle = filterBtn.dataset.filterTitle || `メディア [ID:${vSerial}]`;
        const isOff = filterBtn.dataset.isOffline === '1';
        if (vSerial && typeof setFilter === 'function') {
          setFilter('folder', '', fTitle, {
            volumeSerial: vSerial,
            serialMode: 'match',
            isOffline: isOff,
          });
        }
        return;
      }
      const renameBtn = e.target.closest('.inspector-vol-rename-btn');
      if (renameBtn) {
        e.preventDefault();
        e.stopPropagation();
        const vSerial = renameBtn.dataset.volumeSerial || '';
        if (vSerial && typeof window.promptRenameVolume === 'function') {
          await window.promptRenameVolume(
            vSerial,
            renameBtn.dataset.customName || '',
            renameBtn.dataset.volLabel || '',
            renameBtn.dataset.drive || ''
          );
        }
        return;
      }
      const item = e.target.closest('.multi-meta-item');
      if (item && !item.classList.contains('active')) {
        const pid = parseInt(item.dataset.photoId, 10);
        if (pid) {
          fetch(_buildPhotoDetailUrl(pid))
            .then(res => {
              if (!res.ok) throw new Error(`HTTP error ${res.status}`);
              return res.json();
            })
            .then(p => {
              if (p) {
                state.activeInspectorPhotoId = p.id;
                showSingleInspector(p);
              }
            })
            .catch(err => {
              console.error('写真切り替え失敗:', err);
              if (typeof showToast === 'function') showToast('写真情報の取得に失敗しました', 'warning');
            });
        }
      }
    });
  }

  // 単一インスペクタ: ジオタグ削除
  const clearGpsBtn = elements.inspectorClearGpsBtn || document.getElementById('inspectorClearGpsBtn');
  if (clearGpsBtn) {
    clearGpsBtn.addEventListener('click', async () => {
      const pid = state.activeInspectorPhotoId;
      if (!pid) return;
      const photo = typeof findPhotoByIdAnywhere === 'function'
        ? findPhotoByIdAnywhere(pid)
        : state.photos.find(p => p.id === pid);
      if (!photo) return;

      const confirmed = typeof showConfirmModal === 'function'
        ? await showConfirmModal({
            title: 'ジオタグ情報の削除',
            subtitle: 'データベース上の位置情報をクリア',
            icon: 'map-pin',
            targetName: photo.file_name,
            headingSuffix: 'のジオタグ情報をDBから削除しますか？',
            descriptionLines: [
              'SQLiteデータベースから緯度・経度・地名情報を削除します。',
              '※ 元の写真ファイル（EXIF）は変更されません。',
            ],
            confirmText: 'ジオタグを削除',
            confirmVariant: 'danger',
          })
        : confirm(
            `「${photo.file_name}」のジオタグ情報（緯度・経度・地名）をSQLiteデータベースから削除しますか？\n\n` +
            `※ 元の写真ファイル（EXIF）は変更されません。`
          );
      if (!confirmed) return;

      try {
        const res = await fetch(`/api/photo/${pid}/gps`, { method: 'DELETE' });
        if (!res.ok) throw new Error(`HTTP error ${res.status}`);

        // 状態更新（全インスタンス同期）
        const instances = typeof findAllPhotoInstancesById === 'function'
          ? findAllPhotoInstancesById(photo.id)
          : [photo];
        if (!instances.includes(photo)) instances.push(photo);
        instances.forEach(inst => {
          inst.latitude = null;
          inst.longitude = null;
          inst.gps_source = null;
          inst.country = null;
          inst.state = null;
          inst.city = null;
        });

        state.activeInspectorPhotoId = photo.id;
        const isSingleSelectedTarget = state.selectedPhotoIds.size === 1 && state.selectedPhotoIds.has(photo.id);
        if (state.currentPhotoIndex < 0 && state.selectedPhotoIds.size > 0 && !isSingleSelectedTarget && typeof clearSelection === 'function') {
          clearSelection();
        }
        showSingleInspector(photo);
        if (typeof showToast === 'function') {
          showToast('ジオタグ情報を削除しました', 'info');
        }
        if (window.loadLocationTree) window.loadLocationTree();
        if (state.activeLocation && typeof fetchPhotos === 'function') {
          await fetchPhotos();
        }
      } catch (err) {
        console.error('ジオタグ削除エラー:', err);
        if (typeof showToast === 'function') {
          showToast('ジオタグの削除に失敗しました', 'error');
        }
      }
    });
  }

  // 一括インスペクタ: ジオタグ削除
  const batchClearGpsBtnEl = elements.batchClearGpsBtn || document.getElementById('batchClearGpsBtn');
  if (batchClearGpsBtnEl) {
    batchClearGpsBtnEl.addEventListener('click', () => {
      if (typeof executeBatchClearGps === 'function') executeBatchClearGps();
    });
  }

  // 一括インスペクタ: ジオタグ準用
  const batchInferGpsBtnEl = elements.batchInferGpsBtn || document.getElementById('batchInferGpsBtn');
  if (batchInferGpsBtnEl) {
    batchInferGpsBtnEl.addEventListener('click', () => {
      if (typeof executeBatchInferGps === 'function') executeBatchInferGps();
    });
  }
}
