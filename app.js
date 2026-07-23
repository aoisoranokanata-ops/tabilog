'use strict';

/* =====================================================
   旅ログ MVP
   - 全データは端末内の IndexedDB に保存（外部送信なし）
   - 新規記録は「カテゴリ → 評価1タップ」で即保存
   ===================================================== */

/* ---------- 定数 ---------- */
const DB_NAME = 'tabilog';
const DB_VERSION = 1;
const STORE = 'records';

const CATEGORIES = ['飲食店', '景勝地', 'ホテル', '道の駅', 'その他'];
// 星評価を表示するカテゴリ（それ以外は星を持たない）
const STAR_CATEGORIES = new Set(['飲食店', 'ホテル', '道の駅']);

// クイック評価（6段階）。内部は数値で保持し、並び替えに使う
const RATINGS = [
  { value: 6, label: 'とても良い' },
  { value: 5, label: '良い' },
  { value: 4, label: '普通' },
  { value: 3, label: 'まあまあ' },
  { value: 2, label: 'いまいち' },
  { value: 1, label: '期待外れ' },
];
const ratingLabel = (v) => (RATINGS.find((r) => r.value === v) || { label: '—' }).label;

/* ---------- IndexedDB 薄いラッパー ---------- */
let _dbPromise = null;

function openDB() {
  if (_dbPromise) return _dbPromise;
  _dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      // 初回のみストアを作成
      if (!req.result.objectStoreNames.contains(STORE)) {
        req.result.createObjectStore(STORE, { keyPath: 'id' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return _dbPromise;
}

async function dbGetAll() {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const req = db.transaction(STORE).objectStore(STORE).getAll();
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

// put / delete / clear / 一括put は「トランザクション完了」を待って解決する
function withWriteTx(fn) {
  return openDB().then((db) => new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, 'readwrite');
    fn(tx.objectStore(STORE));
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  }));
}
const dbPut = (record) => withWriteTx((s) => s.put(record));
const dbDelete = (id) => withWriteTx((s) => s.delete(id));
const dbClear = () => withWriteTx((s) => s.clear());
const dbBulkPut = (records) => withWriteTx((s) => records.forEach((r) => s.put(r)));

/* ---------- 状態 ---------- */
let records = [];                 // メモリ上の全記録（DBと同期）
const state = { category: '', rating: 0, sort: 'date-desc', query: '' };

let editingId = null;             // 編集中の記録id（nullなら新規追加モード）
let draft = {};                   // フォーム入力中の値（カテゴリ・評価・星・位置）
let pendingImport = null;         // 読み込み待ちのバックアップデータ

/* ---------- DOM ---------- */
const $ = (id) => document.getElementById(id);
const listEl = $('recordList');
const recordDialog = $('recordDialog');
const importDialog = $('importDialog');

/* ---------- ユーティリティ ---------- */
const genId = () =>
  (crypto.randomUUID ? crypto.randomUUID()
    : 'id-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2));

// innerHTMLに差し込む文字列は必ずエスケープする
function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
}

function fmtDate(iso) {
  const d = new Date(iso);
  if (isNaN(d)) return '';
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}/${p(d.getMonth() + 1)}/${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

// 緯度経度からGoogleマップリンクを生成（地図表示はしない。リンクのみ）
function makeMapUrl(lat, lng) {
  return (lat != null && lng != null)
    ? `https://www.google.com/maps?q=${lat},${lng}` : null;
}

let toastTimer = null;
function toast(msg) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 2200);
}

/* ---------- 一覧の描画 ---------- */
function filteredRecords() {
  let list = records.slice();
  if (state.category) list = list.filter((r) => r.category === state.category);
  if (state.rating) list = list.filter((r) => r.rating === state.rating);
  if (state.query) {
    const q = state.query.toLowerCase();
    list = list.filter((r) =>
      [r.name, r.memo, r.category].join(' ').toLowerCase().includes(q));
  }
  const cmp = {
    'date-desc': (a, b) => String(b.createdAt).localeCompare(String(a.createdAt)),
    'date-asc': (a, b) => String(a.createdAt).localeCompare(String(b.createdAt)),
    'rating-desc': (a, b) => b.rating - a.rating || String(b.createdAt).localeCompare(String(a.createdAt)),
    'rating-asc': (a, b) => a.rating - b.rating || String(b.createdAt).localeCompare(String(a.createdAt)),
  }[state.sort];
  return list.sort(cmp);
}

function renderList() {
  const list = filteredRecords();
  $('countLabel').textContent = records.length
    ? `${list.length}件を表示（全${records.length}件）` : '';

  const empty = $('emptyMsg');
  empty.hidden = list.length > 0;
  empty.textContent = records.length
    ? '条件に合う記録がありません'
    : 'まだ記録がありません。「＋記録する」から始めましょう。';

  listEl.innerHTML = list.map((r) => {
    const stars = r.stars
      ? `<span class="stars">${'★'.repeat(r.stars)}${'☆'.repeat(5 - r.stars)}</span>` : '';
    const mapUrl = r.mapUrl || makeMapUrl(r.lat, r.lng);
    const mapLink = mapUrl
      ? `<a class="map-link" href="${esc(mapUrl)}" target="_blank" rel="noopener noreferrer">🗺 マップで開く</a>` : '';
    const memo = r.memo ? `<p class="card-memo">${esc(r.memo)}</p>` : '';
    // 行きたい場所（未訪問）は評価バッジの代わりに専用バッジを出す
    const badge = r.wish
      ? '<span class="badge wish">⭐ 行きたい</span>'
      : `<span class="badge r${r.rating}">${esc(ratingLabel(r.rating))}</span>`;
    return `
      <li class="card" data-id="${esc(r.id)}">
        <div class="card-top">
          ${badge}
          <span class="cat-tag">${esc(r.category)}</span>
          <span class="card-date">${esc(fmtDate(r.createdAt))}</span>
        </div>
        <p class="card-name">${r.name ? esc(r.name) : '<span class="no-name">（名称なし）</span>'} ${stars}</p>
        ${memo}
        <div class="card-actions">
          ${mapLink}
          <span class="spacer"></span>
          <button class="ghost-btn" type="button" data-action="edit">編集</button>
          <button class="ghost-btn danger" type="button" data-action="delete">削除</button>
        </div>
      </li>`;
  }).join('');

  // 地図・実績ビューの追従更新と新規実績の判定（ファイル末尾のタブ拡張側で定義）
  syncExtraViews();
}

async function refresh() {
  records = await dbGetAll();
  renderList();
}

/* ---------- 記録シート（追加・編集） ---------- */
function buildFormControls() {
  // カテゴリチップ
  $('categoryChips').innerHTML = CATEGORIES.map((c) =>
    `<button class="chip" type="button" data-cat="${esc(c)}">${esc(c)}</button>`).join('');

  // 6段階評価ボタン（大きく縦並び）
  $('ratingButtons').innerHTML = RATINGS.map((r) =>
    `<button class="rating-btn r${r.value}" type="button" data-rating="${r.value}">${esc(r.label)}</button>`).join('');

  // 星ボタン（1〜5）
  $('starButtons').innerHTML = [1, 2, 3, 4, 5].map((n) =>
    `<button class="star-btn" type="button" data-star="${n}">★</button>`).join('');
}

// draft の内容をシートUIへ反映する
function syncSheetUI() {
  const isEdit = editingId !== null;

  document.querySelectorAll('#categoryChips .chip').forEach((b) =>
    b.classList.toggle('on', b.dataset.cat === draft.category));

  const canRate = !!draft.category;
  document.querySelectorAll('#ratingButtons .rating-btn').forEach((b) => {
    b.disabled = !canRate;
    b.classList.toggle('on', Number(b.dataset.rating) === draft.rating);
  });
  $('ratingHint').textContent = !canRate
    ? '（カテゴリを選ぶとタップできます）'
    : (isEdit ? '（タップで選択）' : '（タップした瞬間に保存されます）');
  // 行きたい場所（未訪問）の編集時：評価をつけると訪問済みになることを示す
  if (isEdit && draft.wish) $('ratingHint').textContent = '（評価をつけると訪問済みになります）';

  // 星はカテゴリによって表示/非表示
  $('starField').hidden = !STAR_CATEGORIES.has(draft.category);
  document.querySelectorAll('#starButtons .star-btn').forEach((b) =>
    b.classList.toggle('on', Number(b.dataset.star) <= (draft.stars || 0)));

  // 現在地の状態表示
  const geo = $('geoStatus');
  if (draft.lat != null && draft.lng != null) {
    geo.innerHTML = `✓ 記録済み（${draft.lat}, ${draft.lng}）
      <button class="ghost-btn danger" type="button" id="geoClearBtn">解除</button>`;
    const clearBtn = $('geoClearBtn');
    if (clearBtn) clearBtn.onclick = () => {
      draft.lat = null; draft.lng = null;
      applyDraftCoordsToInputs();  // 解除時は緯度経度欄もクリア
      syncSheetUI();
    };
  } else if (!geo.dataset.busy) {
    geo.textContent = '';
  }
  // 注意：緯度経度欄へはここでは書き込まない（入力途中の値を消さないため。
  // 現在地・地図ピン・貼り付け成功時に applyDraftCoordsToInputs() で明示的に反映する）
}

function openSheet(record) {
  editingId = record ? record.id : null;
  draft = record
    ? { category: record.category, rating: record.rating, stars: record.stars || 0, lat: record.lat ?? null, lng: record.lng ?? null, wish: !!record.wish }
    : { category: '', rating: 0, stars: 0, lat: null, lng: null, wish: false };

  $('dialogTitle').textContent = record ? '記録を編集' : '記録する';
  $('nameInput').value = record ? (record.name || '') : '';
  $('memoInput').value = record ? (record.memo || '') : '';
  $('saveBtn').hidden = !record;               // 保存ボタンは編集時のみ
  $('optionalFields').open = !!record;         // 編集時は任意項目を開いておく
  delete $('geoStatus').dataset.busy;
  closePickMap();      // 前回開いたままのミニ地図をリセット（ピン止め拡張側で定義）
  resetCoordInputs();  // 貼り付け欄とエラー表示をリセット（座標入力拡張側で定義）

  syncSheetUI();
  recordDialog.showModal();
}

function closeSheet() {
  recordDialog.close();
  editingId = null;
}

// フォームの現在値から保存用オブジェクトを作る
function collectForm() {
  return {
    category: draft.category,
    rating: draft.rating,
    // 星は対象カテゴリのときだけ保持する
    stars: STAR_CATEGORIES.has(draft.category) && draft.stars ? draft.stars : null,
    name: $('nameInput').value.trim(),
    memo: $('memoInput').value.trim(),
    // 位置は緯度経度の入力欄を「正」として読む（現在地・地図ピン経由の値も
    // syncSheetUI が欄へ反映済みなので、ここに一本化される）
    ...readCoordInputs(),
  };
}

async function saveRecord() {
  const f = collectForm();
  // 座標欄が不正な形式なら保存せずエラー表示
  if (f.coordInvalid) {
    showCoordError(true);
    $('optionalFields').open = true;  // エラー箇所が見えるように任意欄を開く
    return;
  }
  delete f.coordInvalid;
  // カテゴリと評価は必須（ただし「行きたい場所」の編集中は未評価のままでよい）
  if (!f.category || (!f.rating && !draft.wish)) return;
  const now = new Date().toISOString();

  let rec;
  if (editingId) {
    const old = records.find((r) => r.id === editingId);
    rec = { ...old, ...f, updatedAt: now };
  } else {
    rec = { id: genId(), createdAt: now, updatedAt: now, ...f };
  }
  rec.mapUrl = makeMapUrl(rec.lat, rec.lng);  // マップリンクを自動生成

  // 行きたい場所は評価がついた時点で「訪問済み」に変わる（フラグを外す）
  if (draft.wish && !f.rating) rec.wish = true;
  else delete rec.wish;

  const msg = editingId ? '更新しました' : '保存しました';
  await dbPut(rec);
  closeSheet();
  await refresh();
  toast(msg);
}

async function deleteRecord(id) {
  const rec = records.find((r) => r.id === id);
  if (!rec) return;
  // 破壊的操作なので確認を挟む
  if (!confirm(`この記録を削除しますか？\n${rec.name || '（名称なし）'} / ${rec.category}`)) return;
  await dbDelete(id);
  await refresh();
  toast('削除しました');
}

/* ---------- 現在地の取得 ---------- */
function captureLocation() {
  const geo = $('geoStatus');
  if (!navigator.geolocation) {
    geo.textContent = 'この端末では位置情報を取得できません';
    return;
  }
  geo.dataset.busy = '1';
  geo.textContent = '取得中…';
  navigator.geolocation.getCurrentPosition(
    (pos) => {
      // 小数6桁（約10cm精度）に丸めて保存
      draft.lat = Math.round(pos.coords.latitude * 1e6) / 1e6;
      draft.lng = Math.round(pos.coords.longitude * 1e6) / 1e6;
      delete geo.dataset.busy;
      applyDraftCoordsToInputs();  // 緯度経度欄にも反映
      syncSheetUI();
    },
    () => {
      // 失敗しても記録自体は成立する（メモ等で補完可能）
      delete geo.dataset.busy;
      geo.textContent = '取得できませんでした（あとで編集からも試せます）';
    },
    { enableHighAccuracy: true, timeout: 10000 }
  );
}

/* ---------- JSONバックアップ ---------- */
function exportJSON() {
  if (!records.length) { toast('記録がありません'); return; }
  const data = {
    app: 'tabilog',
    version: 1,
    exportedAt: new Date().toISOString(),
    records,
  };
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  const filename = `tabilog-backup-${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}.json`;

  // Blob → aタグクリックでダウンロード（外部送信なし）
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
  toast(`${records.length}件を書き出しました`);
}

// 読み込んだ生データを検証・補完して正規化する（不正な行はスキップ）
function normalizeRecord(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const wish = raw.wish === true;  // 行きたい場所（未訪問）。無ければ従来どおり訪問済み扱い
  let rating = Number(raw.rating);
  if (!Number.isInteger(rating) || rating < 1 || rating > 6) {
    if (!wish) return null;  // 通常記録は評価必須
    rating = 0;              // 行きたい場所だけ未評価(0)を許容
  }
  const now = new Date().toISOString();
  const num = (v) => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
  const stars = num(raw.stars);
  const lat = num(raw.lat);
  const lng = num(raw.lng);
  return {
    id: typeof raw.id === 'string' && raw.id ? raw.id : genId(),
    createdAt: raw.createdAt || now,
    updatedAt: raw.updatedAt || raw.createdAt || now,
    category: CATEGORIES.includes(raw.category) ? raw.category : 'その他',
    name: String(raw.name ?? '').slice(0, 100),
    rating,
    stars: stars >= 1 && stars <= 5 ? Math.round(stars) : null,
    lat, lng,
    mapUrl: makeMapUrl(lat, lng),
    memo: String(raw.memo ?? '').slice(0, 500),
    ...(wish ? { wish: true } : {}),
  };
}

function handleImportFile(file) {
  const reader = new FileReader();
  reader.onload = () => {
    try {
      const parsed = JSON.parse(reader.result);
      // {records:[...]} 形式と素の配列の両方を受け付ける
      const rawList = Array.isArray(parsed) ? parsed : parsed.records;
      if (!Array.isArray(rawList)) throw new Error('records not found');
      const normalized = rawList.map(normalizeRecord).filter(Boolean);
      if (!normalized.length) throw new Error('no valid records');

      pendingImport = normalized;
      $('importSummary').textContent =
        `ファイル内の記録：${normalized.length}件 / 現在の記録：${records.length}件。取り込み方法を選んでください。`;
      importDialog.showModal();
    } catch (e) {
      toast('読み込めませんでした（JSON形式を確認してください）');
    }
  };
  reader.readAsText(file);
}

async function applyImport(mode) {
  if (!pendingImport) return;
  if (mode === 'overwrite') {
    // 上書きは破壊的操作なので再確認
    if (!confirm(`現在の${records.length}件をすべて置き換えます。よろしいですか？`)) return;
    await dbClear();
    await dbBulkPut(pendingImport);
    toast(`${pendingImport.length}件で上書きしました`);
  } else {
    // マージ：既存idと重複するものはスキップ
    const existing = new Set(records.map((r) => r.id));
    const added = pendingImport.filter((r) => !existing.has(r.id));
    await dbBulkPut(added);
    toast(`マージ完了：追加${added.length}件 / スキップ${pendingImport.length - added.length}件`);
  }
  pendingImport = null;
  importDialog.close();
  await refresh();
}

/* ---------- イベント登録 ---------- */
function bindEvents() {
  // 新規記録
  $('addBtn').addEventListener('click', () => openSheet(null));
  $('closeDialogBtn').addEventListener('click', closeSheet);
  $('saveBtn').addEventListener('click', saveRecord);

  // カテゴリ選択
  $('categoryChips').addEventListener('click', (e) => {
    const chip = e.target.closest('.chip');
    if (!chip) return;
    draft.category = chip.dataset.cat;
    syncSheetUI();
  });

  // 評価タップ：新規なら即保存、編集なら選択のみ
  $('ratingButtons').addEventListener('click', (e) => {
    const btn = e.target.closest('.rating-btn');
    if (!btn || btn.disabled) return;
    draft.rating = Number(btn.dataset.rating);
    syncSheetUI();
    if (editingId === null) {
      // 軽い視覚フィードバックを見せてから保存
      btn.classList.add('flash');
      setTimeout(saveRecord, 220);
    }
  });

  // 星：同じ星をもう一度タップで解除
  $('starButtons').addEventListener('click', (e) => {
    const btn = e.target.closest('.star-btn');
    if (!btn) return;
    const n = Number(btn.dataset.star);
    draft.stars = (draft.stars === n) ? 0 : n;
    syncSheetUI();
  });

  $('geoBtn').addEventListener('click', captureLocation);

  // 一覧のカード操作（イベントデリゲーション）
  listEl.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-action]');
    if (!btn) return;
    const id = btn.closest('.card').dataset.id;
    if (btn.dataset.action === 'edit') {
      openSheet(records.find((r) => r.id === id));
    } else if (btn.dataset.action === 'delete') {
      deleteRecord(id);
    }
  });

  // フィルタ・検索・並び替え
  $('filterCategory').addEventListener('change', (e) => { state.category = e.target.value; renderList(); });
  $('filterRating').addEventListener('change', (e) => { state.rating = Number(e.target.value); renderList(); });
  $('sortOrder').addEventListener('change', (e) => { state.sort = e.target.value; renderList(); });
  $('searchInput').addEventListener('input', (e) => { state.query = e.target.value.trim(); renderList(); });

  // バックアップ
  $('exportBtn').addEventListener('click', exportJSON);
  $('importBtn').addEventListener('click', () => $('importFile').click());
  $('importFile').addEventListener('change', (e) => {
    const file = e.target.files[0];
    if (file) handleImportFile(file);
    e.target.value = '';  // 同じファイルを再選択できるようにリセット
  });
  $('importMergeBtn').addEventListener('click', () => applyImport('merge'));
  $('importOverwriteBtn').addEventListener('click', () => applyImport('overwrite'));
  $('importCancelBtn').addEventListener('click', () => { pendingImport = null; importDialog.close(); });
}

/* ---------- フィルタ用セレクトの生成 ---------- */
function buildFilterControls() {
  $('filterCategory').innerHTML =
    '<option value="">カテゴリ：すべて</option>' +
    CATEGORIES.map((c) => `<option value="${esc(c)}">${esc(c)}</option>`).join('');

  $('filterRating').innerHTML =
    '<option value="0">評価：すべて</option>' +
    RATINGS.map((r) => `<option value="${r.value}">${esc(r.label)}</option>`).join('');

  $('sortOrder').innerHTML = `
    <option value="date-desc">新しい順</option>
    <option value="date-asc">古い順</option>
    <option value="rating-desc">評価が高い順</option>
    <option value="rating-asc">評価が低い順</option>`;
}

/* ---------- 起動 ---------- */
(async function init() {
  buildFormControls();
  buildFilterControls();
  bindEvents();
  await refresh();
})();

/* =====================================================
   追加差分：タブ切り替え＋地図ビュー＋実績バッジ
   - すべて既存データ(records)からの導出のみ。
     IndexedDBスキーマ・保存処理・一覧の挙動は変更しない
   ===================================================== */

/* ---------- タブ切り替え ---------- */
let currentView = 'list';

function showView(view) {
  currentView = view;
  $('listView').hidden = view !== 'list';
  $('mapView').hidden = view !== 'map';
  $('badgeView').hidden = view !== 'badge';
  document.querySelectorAll('.tab-bar .tab-btn').forEach((b) =>
    b.classList.toggle('on', b.dataset.view === view));
  if (view === 'map') initOrUpdateMap();
  if (view === 'badge') renderBadgeView();
}

document.querySelector('.tab-bar').addEventListener('click', (e) => {
  const btn = e.target.closest('.tab-btn');
  if (btn) showView(btn.dataset.view);
});

// renderList の末尾から呼ばれる：表示中のビューを追従更新し、新規実績を判定
function syncExtraViews() {
  checkNewBadges();
  if (currentView === 'map') initOrUpdateMap();
  if (currentView === 'badge') renderBadgeView();
}

/* ---------- 地図ビュー（Leaflet + OpenStreetMap） ---------- */
let map = null;
let markerLayer = null;

// ピン色はCSS変数から取得し、一覧のバッジ色と完全に統一する
function ratingColor(v) {
  return getComputedStyle(document.documentElement)
    .getPropertyValue(`--r${v}`).trim() || '#888888';
}

// オフライン時の案内（タイルは通信必須。アプリ本体は動く）
function updateOfflineNotice() {
  $('mapOffline').hidden = navigator.onLine;
}
window.addEventListener('online', updateOfflineNotice);
window.addEventListener('offline', updateOfflineNotice);

function initOrUpdateMap() {
  updateOfflineNotice();
  if (typeof L === 'undefined') {
    // Leaflet自体が読めていない（キャッシュ前にオフラインだった等）
    $('mapOffline').hidden = false;
    return;
  }
  if (!map) {
    map = L.map('map');
    L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19,
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
    }).addTo(map);
    markerLayer = L.layerGroup().addTo(map);
  }
  // hidden解除直後はサイズ計算が狂うため、表示後に再計算させる
  setTimeout(() => map.invalidateSize(), 0);

  // 一覧と同じ絞り込みを適用し、緯度経度の無い記録はスキップ
  markerLayer.clearLayers();
  const pts = filteredRecords().filter((r) => r.lat != null && r.lng != null);
  pts.forEach((r) => {
    const marker = L.circleMarker([r.lat, r.lng], {
      radius: 9,
      color: '#ffffff',
      weight: 2,
      // 行きたい場所はアクセント色で訪問済みと見分ける
      fillColor: r.wish ? accentColor() : ratingColor(r.rating),
      fillOpacity: 0.95,
    }).addTo(markerLayer);

    const stars = r.stars ? ` ${'★'.repeat(r.stars)}` : '';
    const mapUrl = r.mapUrl || makeMapUrl(r.lat, r.lng);
    marker.bindPopup(`
      <div class="pin-popup">
        <strong>${esc(r.name || '（名称なし）')}</strong><br>
        ${esc(r.category)}／${r.wish ? '⭐ 行きたい' : esc(ratingLabel(r.rating))}${stars}<br>
        <span class="pin-date">${esc(fmtDate(r.createdAt))}</span>
        <div class="pin-actions">
          <button type="button" onclick="openSheetFromMap('${esc(r.id)}')">詳細を開く</button>
          <a href="${esc(mapUrl)}" target="_blank" rel="noopener noreferrer">Googleマップで開く</a>
        </div>
      </div>`);
  });

  // 全ピンが収まる範囲に自動フィット。0件なら日本全体
  if (pts.length) {
    map.fitBounds(L.latLngBounds(pts.map((r) => [r.lat, r.lng])),
      { padding: [32, 32], maxZoom: 15 });
  } else {
    map.setView([36.5, 137.8], 5);
  }
}

// ポップアップの「詳細を開く」から既存の編集シートを開く
function openSheetFromMap(id) {
  const rec = records.find((r) => r.id === id);
  if (rec) {
    map.closePopup();
    openSheet(rec);
  }
}

/* ---------- 実績・統計 ---------- */
// 既存データから毎回集計するだけ（新規保存項目は増やさない）
function computeStats() {
  const byCategory = {};
  CATEGORIES.forEach((c) => { byCategory[c] = 0; });
  const byRating = {};
  RATINGS.forEach((r) => { byRating[r.value] = 0; });

  const now = new Date();
  const thisMonth = `${now.getFullYear()}-${now.getMonth()}`;
  let monthCount = 0;
  let geoCount = 0;
  const days = new Set();  // 記録がある日（streak計算用）

  // 実績・統計は「訪問済み」だけを対象にする（行きたい場所は未訪問なので数えない）
  const visited = records.filter((r) => !r.wish);
  visited.forEach((r) => {
    if (byCategory[r.category] !== undefined) byCategory[r.category]++;
    if (byRating[r.rating] !== undefined) byRating[r.rating]++;
    if (r.lat != null && r.lng != null) geoCount++;
    const d = new Date(r.createdAt);
    if (!isNaN(d)) {
      if (`${d.getFullYear()}-${d.getMonth()}` === thisMonth) monthCount++;
      days.add(`${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`);
    }
  });

  // 連続記録日数：今日（今日が未記録なら昨日）から遡って途切れるまで
  const key = (dt) => `${dt.getFullYear()}-${dt.getMonth()}-${dt.getDate()}`;
  const cur = new Date();
  if (!days.has(key(cur))) cur.setDate(cur.getDate() - 1);
  let streak = 0;
  while (days.has(key(cur))) { streak++; cur.setDate(cur.getDate() - 1); }

  return { total: visited.length, byCategory, byRating, monthCount, streak, geoCount };
}

// マイルストーンバッジ定義（条件はその都度判定。永続化しない）
const BADGES = [
  { id: 'first',  icon: '🎒', name: 'はじめの一歩',   desc: '最初の記録をつける',       test: (s) => s.total >= 1 },
  { id: 'r10',    icon: '🥾', name: '旅の常連',       desc: '記録を10件つける',         test: (s) => s.total >= 10 },
  { id: 'r50',    icon: '🧳', name: '旅の達人',       desc: '記録を50件つける',         test: (s) => s.total >= 50 },
  { id: 'r100',   icon: '🏆', name: '生きる旅路',     desc: '記録を100件つける',        test: (s) => s.total >= 100 },
  { id: 'allcat', icon: '🌈', name: '全カテゴリ制覇', desc: '5カテゴリすべてに記録',    test: (s) => CATEGORIES.every((c) => s.byCategory[c] >= 1) },
  { id: 'best10', icon: '💚', name: '絶賛コレクター', desc: '「とても良い」を10件',     test: (s) => s.byRating[6] >= 10 },
  { id: 'geo10',  icon: '📍', name: '地図を彩る人',   desc: '位置情報つき記録を10件',   test: (s) => s.geoCount >= 10 },
  { id: 'month5', icon: '🗓', name: '今月も旅人',     desc: 'ひと月に5件記録する',      test: (s) => s.monthCount >= 5 },
];

const earnedSet = (stats) => new Set(BADGES.filter((b) => b.test(stats)).map((b) => b.id));

// セッション中に新しく達成したバッジがあれば軽く祝う（初回は基準づくりのみ）
let lastEarnedIds = null;
function checkNewBadges() {
  const earned = earnedSet(computeStats());
  if (lastEarnedIds) {
    const fresh = BADGES.filter((b) => earned.has(b.id) && !lastEarnedIds.has(b.id));
    // 「保存しました」トーストと被らないよう少し遅らせる
    if (fresh.length) {
      setTimeout(() => toast(`🎉 実績解除：${fresh.map((b) => b.name).join('・')}`), 1500);
    }
  }
  lastEarnedIds = earned;
}

function renderBadgeView() {
  const s = computeStats();

  // 統計（総数・今月・連続日数・カテゴリ別・評価分布バー）
  const maxRating = Math.max(1, ...Object.values(s.byRating));
  $('statsArea').innerHTML = `
    <div class="stat-cards">
      <div class="stat-card"><span class="stat-num">${s.total}</span><span class="stat-label">総記録</span></div>
      <div class="stat-card"><span class="stat-num">${s.monthCount}</span><span class="stat-label">今月</span></div>
      <div class="stat-card"><span class="stat-num">${s.streak}</span><span class="stat-label">連続日数</span></div>
    </div>
    <p class="field-label">カテゴリ別</p>
    <div class="cat-stats">${CATEGORIES.map((c) =>
      `<span class="cat-stat">${esc(c)} <strong>${s.byCategory[c]}</strong></span>`).join('')}</div>
    <p class="field-label">評価の分布</p>
    <div class="dist">${RATINGS.map((r) => `
      <div class="dist-row">
        <span class="dist-label">${esc(r.label)}</span>
        <span class="dist-bar"><span class="dist-fill r${r.value}" style="width:${(s.byRating[r.value] / maxRating) * 100}%"></span></span>
        <span class="dist-num">${s.byRating[r.value]}</span>
      </div>`).join('')}</div>`;

  // バッジ一覧（獲得済み=点灯 / 未獲得=グレーでロック表示。目標として常に見える）
  const earned = earnedSet(s);
  $('badgeArea').innerHTML = `
    <p class="field-label">マイルストーン</p>
    <div class="badge-grid">${BADGES.map((b) => `
      <div class="badge-card ${earned.has(b.id) ? 'earned' : 'locked'}">
        <span class="badge-icon">${b.icon}</span>
        <span class="badge-name">${esc(b.name)}</span>
        <span class="badge-desc">${esc(b.desc)}</span>
      </div>`).join('')}</div>`;
}

/* =====================================================
   追加差分2：地図タップでピン止め記録
   - A. 地図ビューのピン止めモード（タップ→新規記録 / 行きたい場所）
   - B. 編集シートのミニ地図（タップ・ドラッグで位置をセット/修正）
   - 仮ピンはCSS製divIcon（画像なし）なのでオフラインでも壊れない
   ===================================================== */

/* ---------- 共通ヘルパー ---------- */
function pickPinIcon() {
  return L.divIcon({ className: 'pick-pin', iconSize: [22, 22], iconAnchor: [11, 11] });
}
function fmtCoords(lat, lng) {
  return `${lat.toFixed(6)}, ${lng.toFixed(6)}`;
}
function round6(n) {
  return Math.round(n * 1e6) / 1e6;
}
function accentColor() {
  return getComputedStyle(document.documentElement)
    .getPropertyValue('--accent').trim() || '#2e6e68';
}

/* ---------- A. 地図ビューのピン止めモード ---------- */
let pinMode = false;
let tempPin = null;
let tempLatLng = null;

function setPinMode(on) {
  if (on && !navigator.onLine) {
    // タイルが読めないため案内のみ。感想の記録は「＋記録する」から従来どおり可能
    toast('オフラインのため地図でのピン止めは使えません（記録は「＋記録する」からできます）');
    return;
  }
  if (on && (typeof L === 'undefined' || !map)) return;
  pinMode = on;
  $('pinModeBtn').classList.toggle('on', on);
  $('pinModeBtn').textContent = on
    ? '📌 タップで場所を選択中（もう一度押して終了）'
    : '📌 地図で場所を選んで記録';
  $('map').classList.toggle('pin-cursor', on);
  if (!on) clearTempPin();
  // 地図クリックの監視は初回だけ仕掛ける（既存のinitOrUpdateMapは触らない）
  if (on && !map._pinHooked) {
    map.on('click', (e) => { if (pinMode) placeTempPin(e.latlng); });
    map._pinHooked = true;
  }
}

function placeTempPin(latlng) {
  tempLatLng = { lat: round6(latlng.lat), lng: round6(latlng.lng) };
  if (!tempPin) {
    tempPin = L.marker(latlng, { icon: pickPinIcon(), draggable: true }).addTo(map);
    tempPin.on('dragend', () => {
      const p = tempPin.getLatLng();
      tempLatLng = { lat: round6(p.lat), lng: round6(p.lng) };
      $('pinCoords').textContent = fmtCoords(tempLatLng.lat, tempLatLng.lng);
    });
  } else {
    tempPin.setLatLng(latlng);
  }
  $('pinCoords').textContent = fmtCoords(tempLatLng.lat, tempLatLng.lng);
  $('pinConfirmBar').hidden = false;
}

function clearTempPin() {
  if (tempPin) { map.removeLayer(tempPin); tempPin = null; }
  tempLatLng = null;
  $('pinConfirmBar').hidden = true;
}

$('pinModeBtn').addEventListener('click', () => setPinMode(!pinMode));
$('pinCancelBtn').addEventListener('click', clearTempPin);

// この場所で記録：既存の追加フロー（カテゴリ→評価1タップ）を位置入りで開くだけ
$('pinRecordBtn').addEventListener('click', () => {
  if (!tempLatLng) return;
  const pos = tempLatLng;
  setPinMode(false);
  openSheet(null);
  draft.lat = pos.lat;
  draft.lng = pos.lng;
  $('optionalFields').open = true;  // 位置が入ったことが見えるように任意欄を開く
  applyDraftCoordsToInputs();       // 緯度経度欄にも反映
  syncSheetUI();
});

// 行きたい場所：評価なし(wish)で即保存。編集で評価をつけると訪問済みになる
$('pinWishBtn').addEventListener('click', async () => {
  if (!tempLatLng) return;
  const now = new Date().toISOString();
  await dbPut({
    id: genId(), createdAt: now, updatedAt: now,
    category: 'その他', name: '', rating: 0, stars: null,
    lat: tempLatLng.lat, lng: tempLatLng.lng,
    mapUrl: makeMapUrl(tempLatLng.lat, tempLatLng.lng),
    memo: '', wish: true,
  });
  setPinMode(false);
  await refresh();
  toast('⭐ 行きたい場所を保存しました');
});

/* ---------- B. 編集シートのミニ地図 ---------- */
let pickMap = null;
let pickMarker = null;
let pickLatLng = null;

function openPickMap() {
  if (typeof L === 'undefined') {
    toast('地図を読み込めませんでした（オンラインで一度開くと使えます）');
    return;
  }
  $('pickMapWrap').hidden = false;
  $('pickMapOffline').hidden = navigator.onLine;
  if (!pickMap) {
    pickMap = L.map('pickMap');
    L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19,
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
    }).addTo(pickMap);
    pickMap.on('click', (e) => setPickPoint(e.latlng));
  }
  // hidden解除直後はサイズ計算が狂うため再計算
  setTimeout(() => pickMap.invalidateSize(), 0);

  // 状態をリセットし、位置が既にあればそこを中心に。無ければ日本全体
  if (pickMarker) { pickMap.removeLayer(pickMarker); pickMarker = null; }
  pickLatLng = null;
  $('pickOkBtn').disabled = true;
  $('pickCoords').textContent = '地図をタップして位置を選んでください';
  if (draft.lat != null && draft.lng != null) {
    pickMap.setView([draft.lat, draft.lng], 15);
    setPickPoint(L.latLng(draft.lat, draft.lng));
  } else {
    pickMap.setView([36.5, 137.8], 5);
  }
}

function setPickPoint(latlng) {
  pickLatLng = { lat: round6(latlng.lat), lng: round6(latlng.lng) };
  if (!pickMarker) {
    pickMarker = L.marker(latlng, { icon: pickPinIcon(), draggable: true }).addTo(pickMap);
    pickMarker.on('dragend', () => {
      const p = pickMarker.getLatLng();
      pickLatLng = { lat: round6(p.lat), lng: round6(p.lng) };
      $('pickCoords').textContent = fmtCoords(pickLatLng.lat, pickLatLng.lng);
    });
  } else {
    pickMarker.setLatLng(latlng);
  }
  $('pickCoords').textContent = fmtCoords(pickLatLng.lat, pickLatLng.lng);
  $('pickOkBtn').disabled = false;
}

// openSheet からも呼ばれる（シートを開くたびにミニ地図を畳む）
function closePickMap() {
  $('pickMapWrap').hidden = true;
}

$('pickMapBtn').addEventListener('click', () => {
  if ($('pickMapWrap').hidden) openPickMap();
  else closePickMap();
});

// 決定：選んだ座標を下書き(draft)へ。保存時に既存処理がmapUrlも生成する
$('pickOkBtn').addEventListener('click', () => {
  if (!pickLatLng) return;
  draft.lat = pickLatLng.lat;
  draft.lng = pickLatLng.lng;
  closePickMap();
  applyDraftCoordsToInputs();  // 緯度経度欄にも反映
  syncSheetUI();               // geoStatusに「✓ 記録済み（…）」が表示される
});
$('pickCloseBtn').addEventListener('click', closePickMap);

/* =====================================================
   追加差分3：緯度・経度の手入力
   - 貼り付け欄：Googleマップでコピーした座標やURLをそのまま解釈
   - 個別欄（lat/lng）：保存時はこの欄の値を「正」とする
   - 現在地・地図ピンからの値は syncSheetUI 経由で欄にも反映される
   ===================================================== */

/* ---------- 座標のパース ---------- */
function isValidLat(n) { return Number.isFinite(n) && n >= -90 && n <= 90; }
function isValidLng(n) { return Number.isFinite(n) && n >= -180 && n <= 180; }

// 全角数字・全角記号・読点・括弧などを正規化してからパースする
function normalizeCoordText(text) {
  return String(text)
    .replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xFEE0))  // 全角数字→半角
    .replace(/．/g, '.')
    .replace(/[，、]/g, ',')          // 全角カンマ・読点→カンマ
    .replace(/＠/g, '@')
    .replace(/[－−–—]/g, '-')         // 各種マイナス/ダッシュ→半角ハイフン
    .replace(/　/g, ' ')          // 全角スペース→半角
    .replace(/[()（）]/g, ' ')        // 括弧は区切り扱い
    .trim();
}

// 対応形式：
//   35.681236, 139.767125 ／ 35.681236 139.767125 ／ (35.68…, 139.76…)
//   @35.681236,139.767125 ／ GoogleマップURL内の @lat,lng ／ ?q=lat,lng
//   35°41'07.5"N 139°45'59.9"E（GoogleマップのDMS形式）
//   35.681236N, 139.767125E（方位文字つき10進）
//   全角数字・全角カンマ・読点区切りもOK
function parseCoordText(text) {
  const s = normalizeCoordText(text);
  if (!s) return null;
  const num = '(-?\\d+(?:\\.\\d+)?)';
  const D = '(\\d+(?:\\.\\d+)?)';

  // 1) URL等の @lat,lng ／ ?q=lat,lng
  let m = s.match(new RegExp(`@${num},\\s*${num}`));
  if (!m) m = s.match(new RegExp(`[?&]q=${num},\\s*${num}`));
  if (m) return validCoords(Number(m[1]), Number(m[2]));

  // 2) DMS形式（度分秒＋方位。分・秒は省略可、記号は ' ′ ’ / " ″ ” を許容）
  const dms = `${D}\\s*°\\s*(?:${D}\\s*['′’]\\s*)?(?:${D}\\s*["″”]\\s*)?`;
  m = s.match(new RegExp(`${dms}([NSns])[,\\s]*${dms}([EWew])`));
  if (m) {
    const toDec = (d, mi, se) => Number(d) + (Number(mi) || 0) / 60 + (Number(se) || 0) / 3600;
    const lat = toDec(m[1], m[2], m[3]) * (/[Ss]/.test(m[4]) ? -1 : 1);
    const lng = toDec(m[5], m[6], m[7]) * (/[Ww]/.test(m[8]) ? -1 : 1);
    return validCoords(lat, lng);
  }

  // 3) 方位文字つき10進（35.681236N, 139.767125E）
  m = s.match(new RegExp(`^${D}\\s*([NSns])[,\\s]+${D}\\s*([EWew])$`));
  if (m) {
    return validCoords(
      Number(m[1]) * (/[Ss]/.test(m[2]) ? -1 : 1),
      Number(m[3]) * (/[Ww]/.test(m[4]) ? -1 : 1)
    );
  }

  // 4) 素の「lat, lng」「lat lng」
  m = s.match(new RegExp(`^${num}[,\\s]+${num}$`));
  if (m) return validCoords(Number(m[1]), Number(m[2]));

  return null;
}

// 範囲チェックつきで {lat,lng} を返す（不正なら null）
function validCoords(lat, lng) {
  if (!isValidLat(lat) || !isValidLng(lng)) return null;
  return { lat: round6(lat), lng: round6(lng) };
}

/* ---------- 入力欄の読み書き ---------- */
// 保存時の唯一の情報源。両方空=位置なし、片方だけ・数値でない・範囲外=不正
function readCoordInputs() {
  const latRaw = $('latInput').value.trim();
  const lngRaw = $('lngInput').value.trim();
  if (!latRaw && !lngRaw) return { lat: null, lng: null, coordInvalid: false };
  const lat = Number(latRaw);
  const lng = Number(lngRaw);
  if (!latRaw || !lngRaw || !isValidLat(lat) || !isValidLng(lng)) {
    return { lat: null, lng: null, coordInvalid: true };
  }
  return { lat: round6(lat), lng: round6(lng), coordInvalid: false };
}

// draft → 欄への反映。呼ぶのは「確定イベント」のときだけ
// （現在地取得・地図ピン決定・貼り付け成功・解除・シートを開いた直後）。
// syncSheetUIからは呼ばない＝入力途中の値がカテゴリタップ等で消えない。
function applyDraftCoordsToInputs() {
  $('latInput').value = draft.lat ?? '';
  $('lngInput').value = draft.lng ?? '';
}

// シートを開いたときのリセット（openSheetから呼ばれる。draft初期化後）
function resetCoordInputs() {
  $('coordPaste').value = '';
  showCoordError(false);
  applyDraftCoordsToInputs();  // 編集時は既存の座標を欄へ
}

function showCoordError(on) {
  $('coordError').hidden = !on;
}

/* ---------- イベント ---------- */
// 貼り付け欄：解釈できた時点で緯度経度欄とdraftに展開。
// 解釈できない場合も少し待ってからエラーを出す（貼り付けたのに無反応、を防ぐ）
let coordErrTimer = null;
$('coordPaste').addEventListener('input', () => {
  clearTimeout(coordErrTimer);
  const v = $('coordPaste').value;
  const p = parseCoordText(v);
  if (p) {
    draft.lat = p.lat;
    draft.lng = p.lng;
    showCoordError(false);
    applyDraftCoordsToInputs();  // 緯度経度欄へ展開
    syncSheetUI();               // geoStatusに「✓ 記録済み」表示
    return;
  }
  if (!v.trim()) { showCoordError(false); return; }
  // 手入力の途中かもしれないので600ms待ってから再判定してエラー表示
  coordErrTimer = setTimeout(() => {
    const cur = $('coordPaste').value.trim();
    showCoordError(!!cur && !parseCoordText(cur));
  }, 600);
});
$('coordPaste').addEventListener('change', () => {
  const v = $('coordPaste').value.trim();
  showCoordError(!!v && !parseCoordText(v));
});

// 個別欄の直接編集
['latInput', 'lngInput'].forEach((id) => {
  $(id).addEventListener('input', () => {
    // 「35.68, 139.76」等のペアを緯度欄へ丸ごと貼った場合は自動で分解
    const pair = parseCoordText($(id).value);
    if (pair) {
      draft.lat = pair.lat;
      draft.lng = pair.lng;
      showCoordError(false);
      applyDraftCoordsToInputs();
      syncSheetUI();
      return;
    }
    // 両欄が有効な数値ならdraftにも追従（geoStatus表示のため）
    const c = readCoordInputs();
    if (!c.coordInvalid) {
      draft.lat = c.lat;
      draft.lng = c.lng;
      showCoordError(false);
      syncSheetUI();
    }
  });
  $(id).addEventListener('change', () => showCoordError(readCoordInputs().coordInvalid));
});
