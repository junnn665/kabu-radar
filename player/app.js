// マーカープレイヤー：速度変更・マーカー・マーカー間リピートができる語学／耳コピ用プレイヤー
'use strict';

const $ = (id) => document.getElementById(id);
const audio = $('audio');
const rowsEl = $('rows');

// ---------- 保存（設定・マーカーは localStorage、曲ファイルは IndexedDB） ----------
const LS = {
  get(k, d) { try { const v = localStorage.getItem('mp:' + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem('mp:' + k, JSON.stringify(v)); } catch { /* 保存できない環境 */ } },
};

const settings = Object.assign({
  rew: 5, fwd: 5, preroll: 0, rows: 'auto', gap: false,
  rate: 1, keepPitch: true, repeatAll: false, repeatOne: false, shuffle: false,
}, LS.get('settings', {}));
const saveSettings = () => LS.set('settings', settings);

const db = {
  _p: null,
  open() {
    if (!this._p) {
      this._p = new Promise((res, rej) => {
        const r = indexedDB.open('marker-player', 1);
        r.onupgradeneeded = () => r.result.createObjectStore('tracks', { keyPath: 'id', autoIncrement: true });
        r.onsuccess = () => res(r.result);
        r.onerror = () => rej(r.error);
      });
    }
    return this._p;
  },
  async tx(mode, fn) {
    const d = await this.open();
    return new Promise((res, rej) => {
      const t = d.transaction('tracks', mode);
      const out = fn(t.objectStore('tracks'));
      t.oncomplete = () => res(out && 'result' in out ? out.result : undefined);
      t.onerror = () => rej(t.error);
    });
  },
  add(rec) { return this.tx('readwrite', (s) => s.add(rec)); },
  get(id) { return this.tx('readonly', (s) => s.get(id)); },
  del(id) { return this.tx('readwrite', (s) => s.delete(id)); },
  async meta() {
    const d = await this.open();
    return new Promise((res, rej) => {
      const out = [];
      const req = d.transaction('tracks').objectStore('tracks').openCursor();
      req.onsuccess = () => {
        const c = req.result;
        if (!c) return res(out);
        const { id, name, size } = c.value;
        out.push({ id, name, size });
        c.continue();
      };
      req.onerror = () => rej(req.error);
    });
  },
};

// ---------- 状態 ----------
let library = [];          // [{id, name, size}]
let current = null;        // {id, name}
let markers = [];          // 秒（昇順）
let loop = null;           // マーカー間リピート中の区間 {a, b}
let objectUrl = null;
let rowCount = 0;
let rowNodes = [];
let dragging = false;

const fmt = (s) => {
  if (!isFinite(s) || s < 0) s = 0;
  s = Math.floor(s);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = s % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(x).padStart(2, '0')}` : `${m}:${String(x).padStart(2, '0')}`;
};
const dur = () => (isFinite(audio.duration) ? audio.duration : 0);
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

let toastTimer;
function toast(msg) {
  const t = $('toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, 1300);
}

// ---------- マーカー ----------
const markerKey = () => current && 'markers:' + current.id;
function loadMarkers() { markers = current ? LS.get(markerKey(), []) : []; }
function saveMarkers() { if (current) LS.set(markerKey(), markers); }

function addMarker() {
  if (!current) return;
  const t = Math.round(audio.currentTime * 100) / 100;
  if (markers.some((m) => Math.abs(m - t) < 0.3)) return toast('すでにマーカーがあります');
  markers.push(t);
  markers.sort((a, b) => a - b);
  saveMarkers();
  if (loop) loop = sectionAt(audio.currentTime);
  toast('マーカー追加 ' + fmt(t));
  drawMarkers();
}

function deleteMarker() {
  if (!markers.length) return toast('マーカーがありません');
  const t = audio.currentTime + 0.05;
  let i = -1;
  for (let k = 0; k < markers.length; k++) if (markers[k] <= t) i = k;
  if (i < 0) i = 0;
  const [m] = markers.splice(i, 1);
  saveMarkers();
  if (loop) loop = sectionAt(audio.currentTime);
  toast('マーカー削除 ' + fmt(m));
  drawMarkers();
}

function jumpPrevMarker() {
  // 再生中はマーカー直後1秒以内なら、もう一つ前へ
  const t = audio.currentTime - (audio.paused ? 0.05 : 1) - settings.preroll;
  const prev = [...markers].reverse().find((m) => m < t);
  seek(Math.max(0, (prev ?? 0) - settings.preroll), true);
}

function jumpNextMarker() {
  const t = audio.currentTime + settings.preroll + 0.05;
  const next = markers.find((m) => m > t);
  if (next == null) return toast('この先にマーカーはありません');
  seek(Math.max(0, next - settings.preroll), true);
}

function sectionAt(t) {
  let a = 0, b = dur();
  for (const m of markers) { if (m <= t + 0.01) a = m; else { b = m; break; } }
  return { a, b };
}

function toggleLoop() {
  if (!current) return;
  if (loop) { loop = null; toast('マーカー間リピート：オフ'); }
  else {
    if (!markers.length) toast('マーカーがないので曲全体をくり返します');
    else toast('マーカー間リピート：オン');
    loop = sectionAt(audio.currentTime);
  }
  $('btnMarkerRepeat').classList.toggle('on', !!loop);
  drawMarkers();
}

// ---------- 段（バー）の描画 ----------
function computeRows() {
  if (settings.rows !== 'auto') return Number(settings.rows);
  const h = rowsEl.clientHeight - 12;
  const rowH = window.innerHeight <= 640 ? 26 : 34;
  return Math.max(1, Math.floor(h / rowH));
}

function buildRows() {
  const n = computeRows();
  rowCount = n;
  rowsEl.textContent = '';
  rowNodes = [];
  const seg = dur() / n;
  for (let i = 0; i < n; i++) {
    const row = document.createElement('div');
    row.className = 'row';
    row.innerHTML = '<span class="t"></span><div class="track"><div class="line"><div class="loop" hidden></div><div class="fill"></div></div></div>';
    row.querySelector('.t').textContent = fmt(seg * i);
    rowsEl.appendChild(row);
    rowNodes.push({ row, track: row.querySelector('.track'), fill: row.querySelector('.fill'), loop: row.querySelector('.loop') });
  }
  thumb.remove();
  drawMarkers();
  drawPosition();
}

const thumb = document.createElement('div');
thumb.className = 'thumb';

function drawMarkers() {
  const d = dur();
  const seg = d / rowCount;
  for (const r of rowNodes) r.track.querySelectorAll('.mk').forEach((e) => e.remove());
  if (d > 0) {
    for (const m of markers) {
      const i = Math.min(rowCount - 1, Math.floor(m / seg));
      const el = document.createElement('div');
      el.className = 'mk';
      el.style.left = ((m - seg * i) / seg) * 100 + '%';
      rowNodes[i]?.track.appendChild(el);
    }
  }
  rowNodes.forEach((r, i) => {
    if (!loop || d <= 0) { r.loop.hidden = true; return; }
    const s0 = seg * i, s1 = s0 + seg;
    const a = Math.max(loop.a, s0), b = Math.min(loop.b, s1);
    if (b <= a) { r.loop.hidden = true; return; }
    r.loop.hidden = false;
    r.loop.style.left = ((a - s0) / seg) * 100 + '%';
    r.loop.style.width = ((b - a) / seg) * 100 + '%';
  });
  renderMarkerList();
}

function drawPosition() {
  const d = dur();
  const t = audio.currentTime;
  $('time').textContent = `${fmt(t)} / ${fmt(d)}`;
  if (!rowCount) return;
  const seg = d > 0 ? d / rowCount : 1;
  const i = d > 0 ? Math.min(rowCount - 1, Math.floor(t / seg)) : 0;
  rowNodes.forEach((r, k) => {
    const w = k < i ? 100 : k > i ? 0 : ((t - seg * k) / seg) * 100;
    r.fill.style.width = clamp(w, 0, 100) + '%';
  });
  const node = rowNodes[i];
  if (node && thumb.parentNode !== node.track) node.track.appendChild(thumb);
  thumb.style.left = d > 0 ? clamp(((t - seg * i) / seg) * 100, 0, 100) + '%' : '0%';
}

// バーをタップ・ドラッグして移動
function posFromPoint(x, y) {
  const d = dur();
  if (!d || !rowNodes.length) return null;
  let idx = 0, best = Infinity;
  rowNodes.forEach((r, i) => {
    const b = r.row.getBoundingClientRect();
    const dist = y < b.top ? b.top - y : y > b.bottom ? y - b.bottom : 0;
    if (dist < best) { best = dist; idx = i; }
  });
  const tb = rowNodes[idx].track.getBoundingClientRect();
  const f = clamp((x - tb.left) / tb.width, 0, 1);
  const seg = d / rowCount;
  return Math.min(d - 0.01, seg * idx + f * seg);
}
rowsEl.addEventListener('pointerdown', (e) => {
  const t = posFromPoint(e.clientX, e.clientY);
  if (t == null) return;
  dragging = true;
  rowsEl.setPointerCapture(e.pointerId);
  seek(t, true);
});
rowsEl.addEventListener('pointermove', (e) => {
  if (!dragging) return;
  const t = posFromPoint(e.clientX, e.clientY);
  if (t != null) seek(t, true);
});
const endDrag = () => { dragging = false; };
rowsEl.addEventListener('pointerup', endDrag);
rowsEl.addEventListener('pointercancel', endDrag);

// ---------- 再生 ----------
function seek(t, byUser) {
  if (!current) return;
  audio.currentTime = clamp(t, 0, dur() || 0);
  if (byUser && loop) { loop = sectionAt(audio.currentTime); drawMarkers(); }
  drawPosition();
  updatePositionState();
}

function applyRate() {
  audio.playbackRate = settings.rate;
  audio.defaultPlaybackRate = settings.rate;
  for (const k of ['preservesPitch', 'webkitPreservesPitch', 'mozPreservesPitch']) if (k in audio) audio[k] = settings.keepPitch;
  $('btnSpeed').textContent = 'x' + (Math.round(settings.rate * 100) % 10 ? settings.rate.toFixed(2) : settings.rate.toFixed(1));
  $('speedValue').textContent = 'x' + settings.rate.toFixed(2);
  $('speedSlider').value = settings.rate;
  document.querySelectorAll('.presets button').forEach((b) => b.classList.toggle('on', Number(b.dataset.rate) === settings.rate));
  updatePositionState();
}
function setRate(r) {
  settings.rate = Math.round(clamp(r, 0.25, 4) * 100) / 100;
  saveSettings();
  applyRate();
}

async function togglePlay() {
  if (!current) { openSheet('libSheet'); return; }
  if (audio.paused) {
    try { await audio.play(); } catch (e) { toast('再生できませんでした'); }
  } else audio.pause();
}

function updatePlayIcon() {
  $('icoPlay').style.display = audio.paused ? '' : 'none';
  $('icoPause').style.display = audio.paused ? 'none' : '';
  $('btnPlay').setAttribute('aria-label', audio.paused ? '再生' : '一時停止');
  if ('mediaSession' in navigator) navigator.mediaSession.playbackState = audio.paused ? 'paused' : 'playing';
}

// 再生位置の監視（マーカー間リピート・描画）
let raf = 0;
let gapUntil = 0;
function tick() {
  raf = 0;
  if (loop && current && !gapUntil) {
    const end = loop.b > loop.a ? loop.b : dur();
    if (audio.currentTime >= end - 0.03 || audio.ended) {
      if (settings.gap) {
        audio.pause();
        gapUntil = 1;
        setTimeout(() => { gapUntil = 0; audio.currentTime = loop ? loop.a : audio.currentTime; audio.play().catch(() => {}); }, 600);
      } else {
        audio.currentTime = loop.a;
        if (audio.paused) audio.play().catch(() => {});
      }
    }
  }
  drawPosition();
  if (!audio.paused || gapUntil) raf = requestAnimationFrame(tick);
}
const startTick = () => { if (!raf) raf = requestAnimationFrame(tick); };

audio.addEventListener('play', () => { updatePlayIcon(); startTick(); });
audio.addEventListener('pause', () => { updatePlayIcon(); savePos(); });
audio.addEventListener('timeupdate', () => { if (audio.paused) drawPosition(); if (loop) startTick(); });
audio.addEventListener('loadedmetadata', () => {
  const pos = LS.get('pos:' + current?.id, 0);
  if (pos > 0 && pos < dur() - 1) audio.currentTime = pos;
  applyRate();
  buildRows();
  updatePositionState();
});
audio.addEventListener('ended', onEnded);
audio.addEventListener('error', () => { if (current) toast('このファイルは再生できません'); });

function onEnded() {
  if (loop) { audio.currentTime = loop.a; audio.play().catch(() => {}); return; }
  if (settings.repeatOne) { audio.currentTime = 0; audio.play().catch(() => {}); return; }
  const next = nextTrackId(1, settings.repeatAll);
  if (next != null) loadTrack(next, true);
}

function nextTrackId(dir, wrap) {
  if (!library.length || !current) return null;
  if (settings.shuffle && library.length > 1) {
    let id;
    do { id = library[Math.floor(Math.random() * library.length)].id; } while (id === current.id);
    return id;
  }
  const i = library.findIndex((t) => t.id === current.id);
  let j = i + dir;
  if (j >= library.length) j = wrap ? 0 : -1;
  if (j < 0 && dir < 0) j = wrap ? library.length - 1 : -1;
  return j >= 0 ? library[j].id : null;
}

function goStart() {
  if (!current) return;
  if (audio.currentTime > 3 || library.length < 2) return seek(0, true);
  const prev = nextTrackId(-1, true);
  if (prev != null) loadTrack(prev, !audio.paused);
}

function savePos() { if (current) LS.set('pos:' + current.id, audio.currentTime); }
setInterval(() => { if (!audio.paused) savePos(); }, 5000);

async function loadTrack(id, autoplay) {
  const rec = await db.get(id);
  if (!rec) return;
  if (current) savePos();
  current = { id: rec.id, name: rec.name };
  LS.set('last', rec.id);
  if (objectUrl) URL.revokeObjectURL(objectUrl);
  objectUrl = URL.createObjectURL(rec.blob);
  loop = null;
  $('btnMarkerRepeat').classList.remove('on');
  loadMarkers();
  $('title').textContent = rec.name;
  document.title = rec.name + ' — マーカープレイヤー';
  audio.src = objectUrl;
  audio.load();
  if (autoplay) audio.play().catch(() => {});
  setMediaSession();
  renderLibrary();
}

// ---------- 曲選択 ----------
async function refreshLibrary() {
  library = (await db.meta()).sort((a, b) => a.name.localeCompare(b.name, 'ja', { numeric: true }));
  renderLibrary();
}

function renderLibrary() {
  const ul = $('libList');
  ul.textContent = '';
  if (!library.length) {
    ul.innerHTML = '<li class="empty">まだ曲がありません。上のボタンから追加してください。</li>';
    return;
  }
  for (const t of library) {
    const li = document.createElement('li');
    if (current && t.id === current.id) li.className = 'current';
    const name = document.createElement('span');
    name.className = 'name';
    name.textContent = t.name;
    name.onclick = () => { loadTrack(t.id, true); closeSheets(); };
    const n = LS.get('markers:' + t.id, []).length;
    const sub = document.createElement('span');
    sub.className = 'sub';
    sub.textContent = (n ? `▼${n}  ` : '') + (t.size / 1048576).toFixed(1) + 'MB';
    const del = document.createElement('button');
    del.className = 'del';
    del.textContent = '✕';
    del.setAttribute('aria-label', t.name + ' を削除');
    del.onclick = async () => {
      if (!confirm(`「${t.name}」を削除しますか？（マーカーも消えます）`)) return;
      await db.del(t.id);
      localStorage.removeItem('mp:markers:' + t.id);
      localStorage.removeItem('mp:pos:' + t.id);
      if (current && current.id === t.id) {
        audio.pause(); audio.removeAttribute('src'); audio.load();
        current = null; markers = []; loop = null;
        $('title').textContent = '曲が選択されていません';
        buildRows();
      }
      refreshLibrary();
    };
    li.append(name, sub, del);
    ul.appendChild(li);
  }
}

$('fileInput').addEventListener('change', async (e) => {
  const files = [...e.target.files];
  e.target.value = '';
  if (!files.length) return;
  let firstId = null;
  for (const f of files) {
    try {
      const id = await db.add({ name: f.name, size: f.size, type: f.type, blob: f, added: Date.now() });
      if (firstId == null) firstId = id;
    } catch (err) {
      toast('保存できませんでした（容量不足の可能性）');
    }
  }
  if (navigator.storage?.persist) navigator.storage.persist().catch(() => {});
  await refreshLibrary();
  toast(`${files.length}曲を追加しました`);
  if (firstId != null && !current) { loadTrack(firstId, false); closeSheets(); }
});

// ---------- シート ----------
function openSheet(id) { closeSheets(); $(id).hidden = false; if (id === 'setSheet') renderMarkerList(); }
function closeSheets() { document.querySelectorAll('.sheet').forEach((s) => { s.hidden = true; }); }
document.querySelectorAll('.sheet').forEach((s) => {
  s.addEventListener('click', (e) => { if (e.target === s || e.target.hasAttribute('data-close')) closeSheets(); });
});

function renderMarkerList() {
  const ul = $('markerList');
  ul.textContent = '';
  if (!markers.length) { ul.innerHTML = '<li class="empty">マーカーはありません</li>'; return; }
  markers.forEach((m, i) => {
    const li = document.createElement('li');
    const name = document.createElement('span');
    name.className = 'name';
    name.textContent = `▼${i + 1}　${fmt(m)}`;
    name.onclick = () => { seek(m, true); closeSheets(); };
    const del = document.createElement('button');
    del.className = 'del';
    del.textContent = '✕';
    del.onclick = () => { markers.splice(i, 1); saveMarkers(); if (loop) loop = sectionAt(audio.currentTime); drawMarkers(); };
    li.append(name, del);
    ul.appendChild(li);
  });
}

function fillSelect(id, values, key, label = (v) => String(v)) {
  const sel = $(id);
  sel.innerHTML = values.map((v) => `<option value="${v}">${label(v)}</option>`).join('');
  sel.value = String(settings[key]);
  sel.onchange = () => {
    settings[key] = sel.value === 'auto' ? 'auto' : Number(sel.value);
    saveSettings();
    if (key === 'rows') buildRows();
  };
}
fillSelect('optRew', [1, 2, 3, 5, 10, 15, 30, 60], 'rew', (v) => v + '秒');
fillSelect('optFwd', [1, 2, 3, 5, 10, 15, 30, 60], 'fwd', (v) => v + '秒');
fillSelect('optPreroll', [0, 0.5, 1, 2, 3], 'preroll', (v) => v + '秒');
fillSelect('optRows', ['auto', 1, 2, 4, 6, 8, 10, 12, 16, 20, 24], 'rows', (v) => (v === 'auto' ? '自動' : v + '段'));
$('optGap').checked = settings.gap;
$('optGap').onchange = (e) => { settings.gap = e.target.checked; saveSettings(); };
$('btnClearMarkers').onclick = () => {
  if (!markers.length || !confirm('この曲のマーカーをすべて削除しますか？')) return;
  markers = []; saveMarkers(); loop = null; $('btnMarkerRepeat').classList.remove('on'); drawMarkers();
};

// ---------- 速度 ----------
$('speedSlider').addEventListener('input', (e) => setRate(Number(e.target.value)));
document.querySelectorAll('.step').forEach((b) => { b.onclick = () => setRate(settings.rate + Number(b.dataset.step)); });
document.querySelectorAll('.presets button').forEach((b) => { b.onclick = () => setRate(Number(b.dataset.rate)); });
$('keepPitch').checked = settings.keepPitch;
$('keepPitch').onchange = (e) => { settings.keepPitch = e.target.checked; saveSettings(); applyRate(); };

// ---------- モード ----------
function renderModes() {
  $('btnRepeatAll').classList.toggle('on', settings.repeatAll);
  $('btnRepeatOne').classList.toggle('on', settings.repeatOne);
  $('btnShuffle').classList.toggle('on', settings.shuffle);
}
$('btnRepeatAll').onclick = () => { settings.repeatAll = !settings.repeatAll; if (settings.repeatAll) settings.repeatOne = false; saveSettings(); renderModes(); toast('全曲リピート：' + (settings.repeatAll ? 'オン' : 'オフ')); };
$('btnRepeatOne').onclick = () => { settings.repeatOne = !settings.repeatOne; if (settings.repeatOne) settings.repeatAll = false; saveSettings(); renderModes(); toast('1曲リピート：' + (settings.repeatOne ? 'オン' : 'オフ')); };
$('btnShuffle').onclick = () => { settings.shuffle = !settings.shuffle; saveSettings(); renderModes(); toast('シャッフル：' + (settings.shuffle ? 'オン' : 'オフ')); };

// ---------- ボタン ----------
$('btnPlay').onclick = togglePlay;
$('btnAddMarker').onclick = addMarker;
$('btnDelMarker').onclick = deleteMarker;
$('btnPrevMarker').onclick = jumpPrevMarker;
$('btnNextMarker').onclick = jumpNextMarker;
$('btnMarkerRepeat').onclick = toggleLoop;
$('btnStart').onclick = goStart;
$('btnRew').onclick = () => seek(audio.currentTime - settings.rew, true);
$('btnFwd').onclick = () => seek(audio.currentTime + settings.fwd, true);
$('btnSpeed').onclick = () => openSheet('speedSheet');
$('btnLibrary').onclick = () => openSheet('libSheet');
$('btnSettings').onclick = () => openSheet('setSheet');

// キーボード（PC用）
document.addEventListener('keydown', (e) => {
  if (e.target.closest('input, select')) return;
  const map = { ' ': togglePlay, m: addMarker, Backspace: deleteMarker, ArrowLeft: () => seek(audio.currentTime - settings.rew, true),
    ArrowRight: () => seek(audio.currentTime + settings.fwd, true), ArrowUp: jumpPrevMarker, ArrowDown: jumpNextMarker, l: toggleLoop };
  const f = map[e.key];
  if (f) { e.preventDefault(); f(); }
});

// ---------- ロック画面・イヤホン操作 ----------
function setMediaSession() {
  if (!('mediaSession' in navigator) || !current) return;
  navigator.mediaSession.metadata = new MediaMetadata({ title: current.name, artist: 'マーカープレイヤー',
    artwork: [{ src: 'icons/icon-512.png', sizes: '512x512', type: 'image/png' }] });
  const h = {
    play: () => audio.play(), pause: () => audio.pause(),
    seekbackward: () => seek(audio.currentTime - settings.rew, true),
    seekforward: () => seek(audio.currentTime + settings.fwd, true),
    previoustrack: () => (markers.length ? jumpPrevMarker() : goStart()),
    nexttrack: () => (markers.length ? jumpNextMarker() : (() => { const n = nextTrackId(1, settings.repeatAll); if (n != null) loadTrack(n, true); })()),
    seekto: (d) => seek(d.seekTime, true),
  };
  for (const [k, f] of Object.entries(h)) { try { navigator.mediaSession.setActionHandler(k, f); } catch { /* 未対応 */ } }
}
function updatePositionState() {
  if (!('mediaSession' in navigator) || !navigator.mediaSession.setPositionState || !dur()) return;
  try { navigator.mediaSession.setPositionState({ duration: dur(), playbackRate: settings.rate, position: clamp(audio.currentTime, 0, dur()) }); } catch { /* 無視 */ }
}

// ---------- 起動 ----------
let resizeTimer;
window.addEventListener('resize', () => { clearTimeout(resizeTimer); resizeTimer = setTimeout(buildRows, 150); });
window.addEventListener('pagehide', savePos);

(async function init() {
  renderModes();
  applyRate();
  buildRows();
  try {
    await refreshLibrary();
    const last = LS.get('last', null);
    if (last != null && library.some((t) => t.id === last)) await loadTrack(last, false);
    else if (!library.length) setTimeout(() => openSheet('libSheet'), 300);
  } catch {
    toast('この端末では曲を保存できません');
  }
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
})();
