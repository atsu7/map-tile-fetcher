/* main.js
   Implements tile fetching, canvas merging, progress, download and retry.
*/

const TILE_SIZE = 256;
const MAX_TILES = 512; // upper bound for safety (tweakable)
const DEFAULT_CONCURRENCY = 8;

const el = id => document.getElementById(id);

let controller = null;
let lastFailures = [];

function setStatus(msg) { el('status').textContent = msg; }
function setFailuresHtml(items) {
  const container = el('failures');
  if (!items || items.length === 0) { container.innerHTML = ''; return; }
  container.innerHTML = `<strong>失敗タイル (${items.length})</strong><ul>${items.map(f => `<li>${f.coord} — <code>${f.url}</code> (${f.status})</li>`).join('')}</ul>`;
}

function templateToUrl(tpl, z, x, y) {
  return tpl.replace(/{z}/g, z).replace(/{x}/g, x).replace(/{y}/g, y);
}

function parseInputs() {
  const z = Number(el('z').value);
  const xmin = Number(el('xmin').value);
  const ymin = Number(el('ymin').value);
  const xmax = Number(el('xmax').value);
  const ymax = Number(el('ymax').value);
  let tpl = el('template').value.trim();
  const swOrigin = !!(el('swOrigin') && el('swOrigin').checked);
  return { z, xmin, ymin, xmax, ymax, tpl, swOrigin };
}

function validate({ z, xmin, ymin, xmax, ymax, tpl }) {
  if (![z, xmin, ymin, xmax, ymax].every(Number.isFinite)) return 'Z/X/Y は整数で指定してください。';
  if (![z, xmin, ymin, xmax, ymax].every(v => Number.isInteger(v))) return 'Z/X/Y は整数で指定してください。';
  if (xmin > xmax || ymin > ymax) return 'Xmin <= Xmax かつ Ymin <= Ymax で指定してください。';
  const count = (xmax - xmin + 1) * (ymax - ymin + 1);
  if (count <= 0) return '範囲が不正です。';
  if (count > MAX_TILES) return `タイル数が多すぎます：${count} > ${MAX_TILES}`;
  if (z < 0 || z > 22) return 'Z は 0〜22 の範囲で指定してください。';
  if (!tpl || !tpl.includes('{z}') || !tpl.includes('{x}') || !tpl.includes('{y}')) return 'テンプレートURLは {z}/{x}/{y} を含めてください。';
  return null;
}

function buildTileList({ z, xmin, ymin, xmax, ymax, tpl, swOrigin }) {
  const list = [];
  for (let y = ymin; y <= ymax; y++) {
    for (let x = xmin; x <= xmax; x++) {
      // if swOrigin is true, flip Y for URL generation: y_flipped = (2^z - 1) - y
      const yForUrl = swOrigin ? (Math.pow(2, z) - 1 - y) : y;
      list.push({ z, x, y, url: templateToUrl(tpl, z, x, yForUrl), coord: `${z}/${x}/${y}` });
    }
  }
  return list;
}

async function fetchTile(item, signal) {
  try {
    const res = await fetch(item.url, { signal, mode: 'cors' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const blob = await res.blob();
    // Prefer createImageBitmap when available
    let bitmap = null;
    if ('createImageBitmap' in window) {
      bitmap = await createImageBitmap(blob);
      return { item, bitmap };
    } else {
      // Fallback: load into Image
      const img = await new Promise((resolve, reject) => {
        const url = URL.createObjectURL(blob);
        const i = new Image();
        i.onload = () => { URL.revokeObjectURL(url); resolve(i); };
        i.onerror = e => { URL.revokeObjectURL(url); reject(e); };
        i.crossOrigin = 'Anonymous';
        i.src = url;
      });
      return { item, image: img };
    }
  } catch (err) {
    return { item, error: err };
  }
}

async function fetchWithConcurrency(list, concurrency, progressCb, signal) {
  const results = new Array(list.length);
  let idx = 0;
  let running = 0;
  return await new Promise((resolve) => {
    function next() {
      if (signal && signal.aborted) {
        resolve(results);
        return;
      }
      if (idx >= list.length && running === 0) {
        resolve(results);
        return;
      }
      while (running < concurrency && idx < list.length) {
        const currentIndex = idx++;
        const item = list[currentIndex];
        running++;
        fetchTile(item, signal).then(r => {
          results[currentIndex] = r;
          running--;
          progressCb && progressCb(currentIndex + 1, list.length, r);
          next();
        });
      }
    }
    next();
  });
}

function createCanvasSafe(width, height) {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  return canvas;
}

function drawResultsToCanvas(results, xmin, ymin, xmax, ymax) {
  const cols = xmax - xmin + 1;
  const rows = ymax - ymin + 1;
  const width = cols * TILE_SIZE;
  const height = rows * TILE_SIZE;
  // Simple safety check for canvas size
  if (width > 16384 || height > 16384) {
    throw new Error(`合成画像が大きすぎます（width:${width}, height:${height}）。ブラウザの制限を超える可能性があります。`);
  }
  const canvas = createCanvasSafe(width, height);
  const ctx = canvas.getContext('2d');
  results.forEach(r => {
    const item = r.item;
    const xIdx = item.x - xmin;
    const yIdx = item.y - ymin;
    const dx = xIdx * TILE_SIZE;
    const dy = yIdx * TILE_SIZE;
    if (r.bitmap) {
      ctx.drawImage(r.bitmap, dx, dy, TILE_SIZE, TILE_SIZE);
    } else if (r.image) {
      ctx.drawImage(r.image, dx, dy, TILE_SIZE, TILE_SIZE);
    } else {
      // draw placeholder for failures
      ctx.fillStyle = '#ddd';
      ctx.fillRect(dx, dy, TILE_SIZE, TILE_SIZE);
      ctx.fillStyle = '#999';
      ctx.fillText('ERR', dx + 8, dy + 20);
    }
  });
  return canvas;
}

function enableButtons({ generating }) {
  el('generate').disabled = generating;
  el('cancel').disabled = !generating;
}

function filenameFor({ z, xmin, xmax, ymin, ymax }) {
  return `tiles_z${z}_x${xmin}-${xmax}_y${ymin}-${ymax}.png`;
}

async function handleGenerate() {
  const inputs = parseInputs();
  const v = validate(inputs);
  if (v) { setStatus(v); return; }
  const list = buildTileList(inputs);
  setStatus(`タイル総数: ${list.length} を取得中...`);
  enableButtons({ generating: true });
  lastFailures = [];

  controller = new AbortController();
  const signal = controller.signal;

  try {
    const results = await fetchWithConcurrency(list, DEFAULT_CONCURRENCY, (done, total, res) => {
      setStatus(`取得中: ${done}/${total}`);
      if (res && res.error) {
        lastFailures.push({ coord: res.item.coord, url: res.item.url, status: res.error.message });
      }
    }, signal);

    // Map results into same order and draw
    const canvas = drawResultsToCanvas(results, inputs.xmin, inputs.ymin, inputs.xmax, inputs.ymax);
    const preview = el('previewCanvas');
    preview.width = canvas.width;
    preview.height = canvas.height;
    const pctx = preview.getContext('2d');
    pctx.clearRect(0, 0, preview.width, preview.height);
    pctx.drawImage(canvas, 0, 0);

    setFailuresHtml(lastFailures);
    setStatus(`完了：取得済み ${results.length - lastFailures.length} / ${results.length}（失敗 ${lastFailures.length} 件）`);
    el('download').disabled = false;
    el('retry').disabled = lastFailures.length === 0;
  } catch (err) {
    if (err.name === 'AbortError') setStatus('処理がキャンセルされました。');
    else setStatus(`エラー: ${err.message}`);
  } finally {
    enableButtons({ generating: false });
    controller = null;
  }
}

function handleDownload() {
  const inputs = parseInputs();
  const preview = el('previewCanvas');
  if (!preview || preview.width === 0) { setStatus('ダウンロードする画像がありません。'); return; }
  preview.toBlob(blob => {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = filenameFor(inputs);
    document.body.appendChild(a);
    a.click();
    a.remove();
    setStatus('ダウンロードを開始しました。');
  }, 'image/png');
}

function handleCancel() {
  if (controller) {
    controller.abort();
    setStatus('キャンセル要求を送信しました。');
  }
}

async function handleRetry() {
  if (!lastFailures || lastFailures.length === 0) return;
  // Build list only from failures
  const items = lastFailures.map(f => {
    const parts = f.coord.split('/');
    const z = Number(parts[0]), x = Number(parts[1]), y = Number(parts[2]);
    return { z, x, y, url: f.url, coord: f.coord };
  });
  setStatus(`失敗分のみ再取得: ${items.length}`);
  enableButtons({ generating: true });
  controller = new AbortController();
  const signal = controller.signal;
  const results = await fetchWithConcurrency(items, DEFAULT_CONCURRENCY, (done, total, r) => {
    setStatus(`再取得中: ${done}/${total}`);
  }, signal);
  // Apply results into current canvas
  const preview = el('previewCanvas');
  if (!preview || preview.width === 0) { setStatus('プレビューがありません。最初に生成してください。'); enableButtons({ generating: false }); return; }
  const pctx = preview.getContext('2d');
  results.forEach(r => {
    if (r && (r.bitmap || r.image)) {
      const parts = r.item.coord.split('/');
      const x = Number(parts[1]);
      const y = Number(parts[2]);
      const xmin = Number(el('xmin').value);
      const ymin = Number(el('ymin').value);
      const dx = (x - xmin) * TILE_SIZE;
      const dy = (y - ymin) * TILE_SIZE;
      if (r.bitmap) pctx.drawImage(r.bitmap, dx, dy, TILE_SIZE, TILE_SIZE);
      else if (r.image) pctx.drawImage(r.image, dx, dy, TILE_SIZE, TILE_SIZE);
    }
  });
  setStatus('再取得完了');
  enableButtons({ generating: false });
}

function setupUI() {
  el('preset').addEventListener('change', e => {
    const v = e.target.value;
    const sw = el('swOrigin');
    if (v === 'custom') {
      el('template').focus();
      if (sw) sw.disabled = false;
    } else {
      el('template').value = v;
      if (sw) { sw.checked = false; sw.disabled = true; }
    }
  });
  // ensure swOrigin is disabled initially unless preset is custom
  const swInit = el('swOrigin');
  if (swInit) swInit.disabled = !(el('preset') && el('preset').value === 'custom');

  el('generate').addEventListener('click', handleGenerate);
  el('download').addEventListener('click', handleDownload);
  el('cancel').addEventListener('click', handleCancel);
  el('retry').addEventListener('click', handleRetry);
}

window.addEventListener('DOMContentLoaded', () => {
  setupUI();
  setStatus('準備完了');
});

// --- Tile info display (横/縦タイル数とサイズpx) ---
function formatNumber(n) { return typeof n === 'number' ? String(n) : '—'; }

function updateTileInfo() {
  const tileInfoEl = el('tileInfo');
  if (!tileInfoEl) return;
  const zv = Number(el('z').value);
  const xmin = Number(el('xmin').value);
  const ymin = Number(el('ymin').value);
  const xmax = Number(el('xmax').value);
  const ymax = Number(el('ymax').value);

  // validate basic numeric values before compute
  if (![zv, xmin, ymin, xmax, ymax].every(Number.isFinite) || ![zv, xmin, ymin, xmax, ymax].every(Number.isInteger)) {
    tileInfoEl.textContent = '横/縦のタイル数: — ／ サイズ(px): —';
    return;
  }
  const cols = xmax - xmin + 1;
  const rows = ymax - ymin + 1;
  if (cols <= 0 || rows <= 0) {
    tileInfoEl.textContent = '範囲が不正です（Xmin<=Xmax, Ymin<=Ymax を確認）。';
    return;
  }
  const widthPx = cols * TILE_SIZE;
  const heightPx = rows * TILE_SIZE;
  tileInfoEl.textContent = `横: ${cols} タイル (${widthPx}px) ／ 縦: ${rows} タイル (${heightPx}px)`;
}

// Attach input listeners to update info in real time
function attachTileInfoListeners() {
  const ids = ['z', 'xmin', 'ymin', 'xmax', 'ymax'];
  ids.forEach(id => {
    const node = el(id);
    if (node) node.addEventListener('input', updateTileInfo);
  });
}

// initialize tile info listeners on setup
const _origSetupUI = setupUI;
setupUI = function() {
  _origSetupUI();
  attachTileInfoListeners();
  // initial compute
  updateTileInfo();
};
