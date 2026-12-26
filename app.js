import {
  Library, Dropbox, ApiError, emptyMemo, renderMemo, markdownLines, toggleTodo, previewText, cleanTag, cleanFolderName,
} from './core.js';

// ---------- 端末の中の保管場所 ----------

const openDb = () => new Promise((resolve, reject) => {
  const req = indexedDB.open('hashirigaki-netacho', 1);
  req.onupgradeneeded = () => {
    req.result.createObjectStore('memos', { keyPath: 'id' });
    req.result.createObjectStore('meta');
  };
  req.onsuccess = () => resolve(req.result);
  req.onerror = () => reject(req.error);
});

const db = await openDb();
const run = (storeName, mode, work) => new Promise((resolve, reject) => {
  const tx = db.transaction(storeName, mode);
  const req = work(tx.objectStore(storeName));
  tx.oncomplete = () => resolve(req.result);
  tx.onerror = tx.onabort = () => reject(tx.error);
});
const store = {
  loadAll: () => run('memos', 'readonly', (s) => s.getAll()),
  put: (rec) => run('memos', 'readwrite', (s) => s.put({ ...rec })),
  remove: (id) => run('memos', 'readwrite', (s) => s.delete(id)),
  getMeta: (key) => run('meta', 'readonly', (s) => s.get(key)),
  setMeta: (key, value) => run('meta', 'readwrite', (s) => s.put(value, key)),
  clear: async () => { await run('memos', 'readwrite', (s) => s.clear()); await run('meta', 'readwrite', (s) => s.clear()); },
};

let auth = (await store.getMeta('auth')) || {};
const api = new Dropbox(() => auth);
const lib = new Library(store, api, () => { refreshEditor(); draw(); });
await lib.load();
navigator.storage?.persist?.().catch(() => {});

// ---------- 小さな道具 ----------

const $ = (id) => document.getElementById(id);
const listEl = $('list'), editorEl = $('editor');

function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue;
    if (key.startsWith('on')) el.addEventListener(key.slice(2), value);
    else if (key === 'class') el.className = value;
    else if (key === 'value') el.value = value;
    else el.setAttribute(key, value === true ? '' : value);
  }
  el.append(...children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false));
  return el;
}

const PATHS = {
  sync: 'M13.4 6.4A5.7 5.7 0 0 0 3 5M2.6 2.4V5.2h2.8M2.6 9.6A5.7 5.7 0 0 0 13 11M13.4 13.6V10.8h-2.8',
  folder: 'M1.8 4.2c0-.7.5-1.2 1.2-1.2h3l1.5 1.7H13c.7 0 1.2.5 1.2 1.2v6c0 .7-.5 1.2-1.2 1.2H3c-.7 0-1.2-.5-1.2-1.2z',
  search: 'M7 11.4A4.4 4.4 0 1 0 7 2.6a4.4 4.4 0 0 0 0 8.8zM10.3 10.3L13.6 13.6',
  plus: 'M8 3v10M3 8h10', close: 'M4 4l8 8M12 4l-8 8', back: 'M10 3L5 8l5 5', check: 'M3.5 8.4l3 3 6-6.6',
  more: 'M3.5 8h.01M8 8h.01M12.5 8h.01',
  archive: 'M1.8 3h12.4v3H1.8zM3 6v7h10V6M6.3 8.8h3.4',
  trash: 'M2.8 4.3h10.4M6 4.3V2.6h4v1.7M4.2 4.3l.6 9h6.4l.6-9',
  all: 'M2 9.5L3.8 3h8.4L14 9.5V13H2zM2 9.5h3.6L6.6 11h2.8l1-1.5H14',
  tag: 'M6 2.5L4.5 13.5M11.5 2.5L10 13.5M2.5 5.8h11.4M2.1 10.2h11.4',
  pen: 'M3 13l.6-2.8L11 2.8l2.2 2.2-7.4 7.4z', gear: 'M2 5h7M12 5h2M2 11h2M7 11h7M10.5 6.5a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3zM5.5 12.5a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3z',
};
function icon(name, size = 20) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  for (const [k, v] of Object.entries({ viewBox: '0 0 16 16', width: size, height: size, 'aria-hidden': 'true' })) svg.setAttribute(k, v);
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('d', PATHS[name]);
  if (name === 'more') path.setAttribute('stroke-width', '2.4');
  svg.append(path);
  return svg;
}

let toastTimer;
function toast(text) {
  $('toast').textContent = text;
  $('toast').classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => $('toast').classList.remove('show'), 2600);
}

const clock = (time) => new Date(time).toLocaleTimeString('ja-JP', { hour: 'numeric', minute: '2-digit' });
const dayClock = (time) => new Date(time).toLocaleString('ja-JP', { month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const spaced = (path) => path.replaceAll('/', ' / ');

// ---------- 同期 ----------

const syncState = { busy: false, last: (await store.getMeta('lastSync')) || 0, problem: '' };
let syncTimer;

async function sync(isManual = false) {
  clearTimeout(syncTimer);
  if (!auth.refreshToken) { if (isManual) openConnect(); return; }
  await flush();
  syncState.busy = true;
  drawStatus();
  try {
    await lib.sync();
    syncState.last = Date.now();
    syncState.problem = '';
    store.setMeta('lastSync', syncState.last);
    if (isManual) toast('同期しました');
  } catch (e) {
    if (e instanceof ApiError && e.status === 401 && !e.summary.includes('scope')) syncState.problem = 'login';
    else if (e instanceof ApiError && e.summary.includes('scope')) syncState.problem = 'Dropboxの許可が足りません。Permissionsで許可を足してから、つなぎ直してください';
    else if (e instanceof TypeError || !navigator.onLine) syncState.problem = 'offline';
    else syncState.problem = e.message || 'error';
    if (isManual) toast(syncState.problem === 'offline' ? '圏外のようです。つながったら同期します' : syncState.problem === 'login' ? 'Dropboxにもう一度つないでください' : '同期できませんでした');
  } finally {
    syncState.busy = Boolean(lib.running);
    drawStatus();
    // 電波が戻った直後は一度目が失敗しやすいので、少し待って試し直す
    if (syncState.problem === 'offline' && navigator.onLine && !document.hidden) syncSoon(4000);
  }
}

function syncSoon(delay = 2500) {
  clearTimeout(syncTimer);
  syncTimer = setTimeout(() => sync(), delay);
}

function statusText() {
  const waiting = lib.pendingCount;
  const tail = waiting ? `（${waiting}件はこのiPhoneの中）` : '';
  if (!auth.refreshToken) return 'Dropboxにつなぐと、Macと同期します';
  if (syncState.problem === 'login') return 'Dropboxとの接続が切れました。ここを押してつなぎ直してください';
  if (syncState.busy) return '同期しています…';
  if (syncState.problem === 'offline') return '圏外です。つながったら同期します' + tail;
  if (syncState.problem) return '同期できませんでした: ' + syncState.problem;
  if (waiting) return `${waiting}件をこれから同期します`;
  return syncState.last ? clock(syncState.last) + ' に同期しました' : '';
}

function drawStatus() {
  const button = $('syncButton'), status = $('status');
  if (!button) return;
  button.classList.toggle('spinning', syncState.busy);
  button.querySelector('.dot').hidden = syncState.busy || !lib.pendingCount;
  status.textContent = statusText();
  status.classList.toggle('warn', Boolean(syncState.problem) && syncState.problem !== 'offline');
  drawInfo();
}

// ---------- 一覧 ----------

let filter = { type: 'all', value: '' };
let query = '';

const inFolder = (rec, path) => rec.folder === path || rec.folder.startsWith(path + '/');

function matches(rec) {
  const memo = lib.parsed(rec);
  if (filter.type === 'archive' ? !memo.archived : memo.archived) return false;
  if (filter.type === 'folder' && !inFolder(rec, filter.value)) return false;
  if (filter.type === 'tag' && !memo.tags.includes(filter.value)) return false;
  const q = query.trim().toLowerCase();
  return !q || [memo.title, memo.body, ...memo.tags].some((t) => t.toLowerCase().includes(q));
}

const titleText = () => ({
  all: 'すべてのネタ', folder: filter.value.split('/').pop(), tag: '#' + filter.value, archive: 'アーカイブ',
}[filter.type]);

let drawQueued = false;
function draw() {
  if (drawQueued) return;
  drawQueued = true;
  requestAnimationFrame(() => { drawQueued = false; drawList(); });
}

const searchInput = h('input', { type: 'search', placeholder: '検索', 'aria-label': 'ネタを検索', enterkeyhint: 'search', autocomplete: 'off',
  oninput: (e) => { query = e.target.value; draw(); }, onkeydown: (e) => { if (e.key === 'Enter' && !e.isComposing) e.target.blur(); } });
const heading = h('h1');
const folderMenuButton = h('button', { class: 'round plain', 'aria-label': 'このフォルダの操作', onclick: openFolderMenu }, icon('more'));
const cards = h('div');
listEl.append(
  h('div', { class: 'head' }, heading, folderMenuButton,
    h('button', { id: 'syncButton', class: 'round', 'aria-label': '今すぐ同期', onclick: () => sync(true) }, icon('sync'), h('span', { class: 'dot', hidden: true })),
    h('button', { class: 'round', 'aria-label': 'フォルダを開く', onclick: openLibrary }, icon('folder'))),
  h('button', { id: 'status', class: 'status', onclick: () => { if (!auth.refreshToken || syncState.problem === 'login') openConnect(); else sync(true); } }),
  h('label', { class: 'search' }, icon('search', 17), searchInput),
  cards,
  h('button', { class: 'write', onclick: startNew }, icon('plus', 19), '書く'),
);

function drawList() {
  heading.textContent = titleText();
  folderMenuButton.hidden = filter.type !== 'folder';
  const recs = lib.active.filter(matches).sort((a, b) => b.date - a.date);
  const pinned = recs.filter((r) => lib.parsed(r).pinned), others = recs.filter((r) => !lib.parsed(r).pinned);
  const parts = [];
  if (!recs.length) {
    parts.push(h('p', { class: 'empty' }, query ? '見つかりませんでした。' : filter.type === 'archive' ? 'アーカイブしたネタはありません。' : 'まだネタがありません。「書く」から始めましょう。'));
  }
  if (pinned.length) parts.push(h('h2', { class: 'group' }, 'ピン留め'), columns(pinned));
  if (others.length) {
    if (pinned.length) parts.push(h('h2', { class: 'group' }, '最近のネタ'));
    parts.push(columns(others));
  }
  cards.replaceChildren(...parts);
  drawStatus();
}

function columns(recs) {
  const count = Math.max(2, Math.min(5, Math.floor(listEl.clientWidth / 240)));
  const cols = Array.from({ length: count }, () => ({ height: 0, el: h('div') }));
  for (const rec of recs) {
    const memo = lib.parsed(rec), preview = previewText(memo.body);
    const shortest = cols.reduce((a, b) => (b.height < a.height ? b : a));
    shortest.el.append(card(rec, memo, preview));
    shortest.height += 3 + (memo.title ? 1 + memo.title.length / 10 : 0)
      + Math.min(8, preview.split('\n').reduce((n, line) => n + Math.ceil((line.length || 1) / 10), 0));
  }
  return h('div', { class: 'columns' }, cols.map((c) => c.el));
}

function card(rec, memo, preview) {
  const foot = [rec.folder && rec.folder.split('/').pop(), ...memo.tags.map((t) => '#' + t)].filter(Boolean).join('  ');
  return h('button', { class: 'card', onclick: () => openEditor(rec, false) },
    memo.pinned && h('span', { class: 'pin on', role: 'img', 'aria-label': 'ピン留め中' }),
    memo.title && h('h2', {}, memo.title), preview && h('p', {}, preview), foot && h('small', {}, foot));
}

// ---------- 書く画面 ----------

let ed = null;       // { rec, memo, editing }
let saveTimer;

function startNew() {
  const rec = lib.create(filter.type === 'folder' ? filter.value : '');
  const memo = emptyMemo();
  if (filter.type === 'tag') memo.tags = [filter.value];
  if (filter.type === 'archive') { filter = { type: 'all', value: '' }; draw(); }
  openEditor(rec, true, memo);
}

function openEditor(rec, editing, memo = structuredClone(lib.parsed(rec))) {
  ed = { rec, memo, editing };
  editorEl.hidden = false;
  drawEditor();
  editorEl.getBoundingClientRect();          // ここで一度配置してから動かす
  editorEl.classList.add('open');
  listEl.classList.add('behind');
  listEl.inert = true;
  if (editing) editorEl.querySelector('textarea').focus({ preventScroll: true });
}

function closeEditor() {
  if (!ed) return;
  document.activeElement?.blur();
  flush();
  ed = null;
  editorEl.classList.remove('open');
  listEl.classList.remove('behind');
  listEl.inert = false;
  setTimeout(() => { if (!ed) { editorEl.hidden = true; editorEl.replaceChildren(); } }, 320);
  draw();
  syncSoon(400);
}

const isBlank = (memo) => !(memo.title + memo.body).trim();

// 画面の内容をメモに写す
function commit() {
  if (!ed) return;
  const { rec, memo } = ed;
  const text = renderMemo(memo);
  const isKnown = lib.recs.has(rec.id);
  if (!isKnown && isBlank(memo)) return;
  if (!isKnown && rec.text === text) return;      // 別の端末で消されたものを、見ただけで戻さない
  if (isKnown && rec.text === text) return;
  rec.text = text;
  rec.date = Date.now();
  rec.deleted = false;
  lib.recs.set(rec.id, rec);
  ed.unsaved = true;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(flush, 250);
  syncSoon();
  drawStatus();
}

async function flush() {
  clearTimeout(saveTimer);
  commitNow();
  if (!ed?.unsaved) return;
  ed.unsaved = false;
  const { rec } = ed;
  try {
    await lib.put(rec);
  } catch {
    if (ed) ed.unsaved = true;
    toast('このiPhoneに保存できませんでした。空き容量を確かめてください');
  }
}

function commitNow() {
  if (!ed) return;
  const area = editorEl.querySelector('textarea'), title = editorEl.querySelector('.title');
  if (area) ed.memo.body = area.value;
  if (title) ed.memo.title = title.value;
  commit();
  clearTimeout(saveTimer);
}

// Mac側で書き換わったものを、書いている最中でなければ映す
function refreshEditor() {
  if (!ed || ed.composing || !lib.recs.has(ed.rec.id)) return;
  if (ed.rec.text === renderMemo(ed.memo)) { drawFoot(); return; }
  if (ed.rec.deleted) return;
  ed.memo = structuredClone(lib.parsed(ed.rec));
  drawEditor();
}

function setMode(editing) {
  flush();
  ed.editing = editing;
  drawEditor();
  if (editing) editorEl.querySelector('textarea').focus({ preventScroll: true });
}

function drawEditor() {
  const { memo, editing } = ed;
  const modeButton = (label, value) => h('button', { 'aria-pressed': String(editing === value), onclick: () => { if (ed.editing !== value) setMode(value); } }, label);
  const composing = { oncompositionstart: () => { ed.composing = true; }, oncompositionend: () => { if (ed) ed.composing = false; } };
  const page = h('div', { class: 'page' });
  if (editing) {
    page.append(
      h('input', { class: 'title', value: memo.title, placeholder: 'タイトル（なくても大丈夫）', 'aria-label': 'タイトル', autocomplete: 'off', enterkeyhint: 'next', ...composing,
        oninput: (e) => { memo.title = e.target.value; commit(); },
        onkeydown: (e) => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); page.querySelector('textarea').focus(); } } }),
      h('textarea', { value: memo.body, placeholder: '思いついたことを、そのまま。', 'aria-label': '本文', ...composing,
        oninput: (e) => { memo.body = e.target.value; commit(); drawInfo(); } }));
  } else {
    page.append(viewOf(memo));
  }
  editorEl.replaceChildren(
    h('div', { class: 'bar' },
      h('button', { class: 'round plain', 'aria-label': '一覧へ戻る', onclick: closeEditor }, icon('back', 24)),
      h('div', { class: 'mode', role: 'group', 'aria-label': '表示の切り替え' }, modeButton('編集', true), modeButton('閲覧', false)),
      h('div', {},
        h('button', { class: 'round plain', 'aria-label': memo.pinned ? 'ピン留めを外す' : 'ピン留めする', onclick: (e) => {
          memo.pinned = !memo.pinned;
          commit();
          e.currentTarget.setAttribute('aria-label', memo.pinned ? 'ピン留めを外す' : 'ピン留めする');
          e.currentTarget.firstChild.classList.toggle('on', memo.pinned);
          toast(memo.pinned ? 'ピン留めしました' : 'ピン留めを外しました');
        } }, h('span', { class: 'pin' + (memo.pinned ? ' on' : ''), style: 'width:20px;height:20px;border-radius:10px' })),
        h('button', { class: 'round plain', 'aria-label': 'そのほかの操作', onclick: openMemoMenu }, icon('more', 22)))),
    page,
    h('div', { class: 'foot' }, h('div', { class: 'chips' }), h('div', { class: 'info' }, h('span'), h('span'))));
  drawFoot();
}

function drawFoot() {
  const { memo, rec } = ed;
  editorEl.querySelector('.chips').replaceChildren(
    h('button', { class: 'chip', onclick: openFolderPicker }, icon('folder', 17), rec.folder ? spaced(rec.folder) : 'フォルダなし'),
    ...memo.tags.map((tag) => h('button', { class: 'chip', 'aria-label': `タグ ${tag} を変える`, onclick: openTagPicker }, '#' + tag)),
    h('button', { class: 'chip', onclick: openTagPicker }, icon('plus', 15), 'タグ'));
  drawInfo();
}

function drawInfo() {
  const info = editorEl.querySelector('.info');
  if (!ed || !info) return;
  const isKnown = lib.recs.has(ed.rec.id);
  info.children[0].textContent = !isKnown ? '書くと自動で保存します'
    : lib.isDirty(ed.rec) ? 'このiPhoneに保存しました' + (syncState.busy ? '・同期しています…' : '') : '同期しました  ' + dayClock(ed.rec.date);
  info.children[1].textContent = [...ed.memo.body.replace(/\s/g, '')].length + '文字';
}

function viewOf(memo) {
  const lines = markdownLines(memo.body);
  return h('div', { class: 'view' }, memo.title && h('h1', {}, memo.title), lines.map((line) => {
    const cls = `l ${line.kind}${line.level ? ' h' + line.level : ''}${line.gap ? ' gap' : ''}${line.done ? ' done' : ''}`;
    const style = line.indent ? `margin-left:${line.indent * 20}px` : undefined;
    const text = h('span', {}, inline(line.text));
    if (line.kind === 'divider') return h('div', { class: cls });
    if (line.kind === 'todo') {
      return h('button', { class: cls, style, role: 'checkbox', 'aria-checked': String(line.done), onclick: (e) => {
        const scroller = editorEl.querySelector('.view'), top = scroller.scrollTop;
        e.preventDefault();
        memo.body = toggleTodo(memo.body, line.id);
        commit();
        const next = viewOf(memo);
        scroller.replaceWith(next);
        next.scrollTop = top;
      } }, h('span', { class: 'box' }, line.done && icon('check', 15)), text);
    }
    const mark = line.kind === 'bullet' ? '•' : line.mark;
    return h('div', { class: cls, style, role: line.kind === 'heading' ? 'heading' : undefined, 'aria-level': line.level }, mark && h('span', { class: 'mark' }, mark), text);
  }));
}

// **太字** と *斜体* と `コード` とリンク
function inline(text) {
  const parts = [];
  const re = /\*\*(.+?)\*\*|`([^`]+)`|\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)|(https?:\/\/[^\s　、。）」]+)/g;
  let last = 0;
  for (const m of text.matchAll(re)) {
    parts.push(text.slice(last, m.index));
    if (m[1]) parts.push(h('strong', {}, m[1]));
    else if (m[2]) parts.push(h('code', {}, m[2]));
    else parts.push(h('a', { href: m[4] || m[5], target: '_blank', rel: 'noopener noreferrer' }, m[3] || m[5]));
    last = m.index + m[0].length;
  }
  parts.push(text.slice(last));
  return parts;
}

// 左端から指で引いて戻る
{
  let start = null;
  editorEl.addEventListener('touchstart', (e) => {
    const t = e.touches[0];
    start = ed && e.touches.length === 1 && t.clientX < 28 ? { x: t.clientX, y: t.clientY, time: Date.now(), active: false } : null;
  }, { passive: true });
  editorEl.addEventListener('touchmove', (e) => {
    if (!start) return;
    const dx = e.touches[0].clientX - start.x, dy = e.touches[0].clientY - start.y;
    if (!start.active) {
      if (Math.abs(dy) > 12 && Math.abs(dy) > dx) { start = null; return; }
      if (dx < 8) return;
      start.active = true;
      editorEl.classList.add('dragging');
      listEl.classList.add('dragging-list');
    }
    e.preventDefault();
    start.dx = Math.max(0, dx);
    editorEl.style.transform = `translate3d(${start.dx}px, 0, 0)`;
    listEl.style.transform = `translate3d(${-22 * (1 - start.dx / innerWidth)}%, 0, 0)`;
  }, { passive: false });
  const end = () => {
    if (!start) return;
    const { active, dx = 0, time } = start;
    start = null;
    if (!active) return;
    editorEl.classList.remove('dragging');
    listEl.classList.remove('dragging-list');
    editorEl.style.transform = listEl.style.transform = '';
    if (dx > innerWidth * 0.35 || (dx > 40 && dx / (Date.now() - time) > 0.4)) closeEditor();
  };
  editorEl.addEventListener('touchend', end);
  editorEl.addEventListener('touchcancel', end);
}

// ---------- 下から出る窓 ----------

function sheet(title, ...content) {
  // 文字を入れる窓は、キーボードに隠れないように画面の上に出す
  const hasInput = content.flat(Infinity).some((el) => el instanceof HTMLInputElement);
  const dialog = h('dialog', { 'aria-label': title, class: hasInput ? 'top' : undefined });
  const close = () => {
    if (dialog.classList.contains('closing')) return;
    dialog.classList.add('closing');
    setTimeout(() => { dialog.close(); dialog.remove(); }, 200);
  };
  dialog.close2 = close;
  dialog.append(h('div', { class: 'sheet-head' }, h('h2', { tabindex: '-1', autofocus: true }, title),
    h('button', { class: 'round', 'aria-label': '閉じる', onclick: close }, icon('close', 18))), ...content.flat(Infinity).filter(Boolean));
  dialog.addEventListener('cancel', (e) => { e.preventDefault(); close(); });
  dialog.addEventListener('click', (e) => { if (e.target === dialog && e.clientY < dialog.getBoundingClientRect().top) close(); });
  document.body.append(dialog);
  dialog.showModal();
  return dialog;
}

const row = (iconName, label, onclick, { count, depth = 0, current = false, danger = false } = {}) =>
  h('button', { class: 'row' + (danger ? ' danger' : ''), style: depth ? `padding-left:${12 + depth * 22}px` : undefined, 'aria-current': current ? 'true' : undefined, onclick },
    icon(iconName), h('span', {}, label), count !== undefined && h('small', {}, String(count)));

function ask(title, { label, value = '', ok = '決定', placeholder = '' }, done) {
  const input = h('input', { class: 'input', value, placeholder, 'aria-label': label, autocomplete: 'off', enterkeyhint: 'done' });
  const submit = () => { const text = input.value.trim(); if (!text) return; d.close2(); done(text); };
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing) submit(); });
  const d = sheet(title, input, h('div', { class: 'actions' }, h('button', { class: 'big', onclick: () => d.close2() }, 'キャンセル'), h('button', { class: 'big pink', onclick: submit }, ok)));
  input.focus();
}

function confirmSheet(title, text, ok, done) {
  const d = sheet(title, h('p', {}, text), h('div', { class: 'actions' },
    h('button', { class: 'big', onclick: () => d.close2() }, 'キャンセル'),
    h('button', { class: 'big red', onclick: () => { d.close2(); done(); } }, ok)));
}

function tagCounts() {
  const counts = new Map();
  for (const rec of lib.active) {
    const memo = lib.parsed(rec);
    if (!memo.archived) for (const tag of memo.tags) counts.set(tag, (counts.get(tag) || 0) + 1);
  }
  return [...counts].sort((a, b) => a[0].localeCompare(b[0], 'ja', { numeric: true }));
}

function openLibrary() {
  const live = lib.active.filter((r) => !lib.parsed(r).archived);
  const go = (type, value = '') => () => { filter = { type, value }; d.close2(); listEl.scrollTop = 0; draw(); };
  const item = (iconName, label, type, value, count, depth) =>
    row(iconName, label, go(type, value), { count, depth, current: filter.type === type && filter.value === value });
  const d = sheet('フォルダ',
    item('all', 'すべてのネタ', 'all', '', live.length),
    h('h3', {}, 'フォルダ'),
    lib.allFolders.map((path) => item('folder', path.split('/').pop(), 'folder', path, live.filter((r) => inFolder(r, path)).length, path.split('/').length - 1)),
    row('plus', '新しいフォルダ', () => { d.close2(); newFolder(''); }),
    tagCounts().length > 0 && [h('h3', {}, 'タグ'), tagCounts().map(([tag, count]) => item('tag', tag, 'tag', tag, count))],
    h('h3', {}, 'そのほか'),
    item('archive', 'アーカイブ', 'archive', '', lib.active.length - live.length),
    row('gear', 'Dropboxの接続', () => { d.close2(); auth.refreshToken ? openSettings() : openConnect(); }));
}

function newFolder(parent, done) {
  ask(parent ? '中に作るフォルダ' : '新しいフォルダ', { label: 'フォルダ名', placeholder: 'フォルダ名' }, async (name) => {
    const clean = cleanFolderName(name);
    if (!clean) return;
    const path = parent ? parent + '/' + clean : clean;
    try {
      await lib.addFolder(path);
      if (done) done(path); else { filter = { type: 'folder', value: path }; draw(); }
      syncSoon(300);
    } catch (e) { toast(e.message); }
  });
}

// つながっているときだけできる操作
async function online(work, success) {
  if (!auth.refreshToken) { toast('先にDropboxにつないでください'); return; }
  syncState.busy = true;
  drawStatus();
  try {
    await work();
    toast(success);
  } catch (e) {
    toast(e instanceof TypeError ? '圏外のようです。つながってからもう一度お試しください'
      : e instanceof ApiError ? (e.summary.includes('conflict') ? '同じ名前のフォルダがあります。' : 'うまくいきませんでした: ' + e.summary) : e.message);
  } finally {
    syncState.busy = false;
    draw();
  }
}

function openFolderMenu() {
  const path = filter.value;
  const d = sheet(path.split('/').pop(),
    row('plus', '中にフォルダを作る', () => { d.close2(); newFolder(path); }),
    row('pen', '名前を変える', () => {
      d.close2();
      ask('フォルダの名前を変える', { label: 'フォルダ名', value: path.split('/').pop() }, (name) => {
        const clean = cleanFolderName(name), parts = path.split('/');
        if (!clean || clean === parts.at(-1)) return;
        const next = [...parts.slice(0, -1), clean].join('/');
        online(async () => { await lib.renameFolder(path, next); filter = { type: 'folder', value: next }; }, '名前を変えました');
      });
    }),
    row('trash', '空のフォルダを削除', () => {
      d.close2();
      online(async () => { await lib.deleteEmptyFolder(path); filter = { type: 'all', value: '' }; }, 'フォルダを削除しました');
    }, { danger: true }));
}

function openFolderPicker() {
  const { rec } = ed;
  const choose = (path) => {
    flush();
    rec.folder = path;
    if (lib.recs.has(rec.id)) lib.put(rec);
    drawFoot();
    syncSoon();
  };
  const pick = (path) => () => { d.close2(); choose(path); };
  const d = sheet('フォルダ', row('all', 'フォルダなし', pick(''), { current: !rec.folder }),
    lib.allFolders.map((path) => row('folder', path.split('/').pop(), pick(path), { depth: path.split('/').length - 1, current: rec.folder === path })),
    row('plus', '新しいフォルダ', () => { d.close2(); newFolder('', choose); }));
}

function openTagPicker() {
  const { memo } = ed;
  const wrap = h('div', { class: 'wrap' });
  const fill = () => {
    const names = [...new Set([...memo.tags, ...tagCounts().map(([t]) => t)])];
    wrap.replaceChildren(...names.map((tag) => {
      const isOn = memo.tags.includes(tag);
      return h('button', { class: 'chip' + (isOn ? ' on' : ''), 'aria-pressed': String(isOn), onclick: () => {
        memo.tags = isOn ? memo.tags.filter((t) => t !== tag) : [...memo.tags, tag];
        update();
      } }, isOn && icon('check', 15), '#' + tag);
    }));
  };
  const update = () => { commit(); fill(); drawFoot(); };
  const input = h('input', { class: 'input', placeholder: '新しいタグ', 'aria-label': '新しいタグ', autocomplete: 'off', enterkeyhint: 'done' });
  const add = () => {
    const tag = cleanTag(input.value);
    if (tag && !memo.tags.includes(tag)) { memo.tags = [...memo.tags, tag]; update(); }
    input.value = '';
  };
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing) add(); });
  fill();
  const d = sheet('タグ', wrap, input, h('div', { class: 'actions' }, h('button', { class: 'big', onclick: add }, '付ける'), h('button', { class: 'big pink', onclick: () => { add(); d.close2(); } }, 'できた')));
}

function openMemoMenu() {
  const { rec, memo } = ed;
  const d = sheet('このネタ',
    row('archive', memo.archived ? '一覧に戻す' : 'アーカイブする', () => {
      d.close2();
      memo.archived = !memo.archived;
      commit();
      closeEditor();
      toast(memo.archived ? 'アーカイブしました' : '一覧に戻しました');
    }),
    row('trash', '削除', () => {
      d.close2();
      confirmSheet('削除しますか？', 'このネタを削除します。Macからも消えます。', '削除', async () => {
        clearTimeout(saveTimer);
        ed = null;
        editorEl.classList.remove('open');
        listEl.classList.remove('behind');
        listEl.inert = false;
        setTimeout(() => { if (!ed) editorEl.hidden = true; }, 320);
        if (lib.recs.has(rec.id)) await lib.delete(rec);
        draw();
        syncSoon(300);
      });
    }, { danger: true }));
}

// ---------- Dropboxとつなぐ ----------

const base64url = (bytes) => btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');

async function openConnect() {
  // 途中で画面が読み直されても続けられるように、合言葉は端末に控えておく
  let pending = await store.getMeta('pendingLogin');
  if (!pending) {
    pending = { verifier: base64url(crypto.getRandomValues(new Uint8Array(48))), appKey: auth.appKey || '' };
    await store.setMeta('pendingLogin', pending);
  }
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(pending.verifier));
  const challenge = base64url(new Uint8Array(digest));

  const key = h('input', { class: 'input', value: pending.appKey, placeholder: 'App key', 'aria-label': 'App key', autocapitalize: 'off', autocorrect: 'off', autocomplete: 'off', spellcheck: 'false' });
  const link = h('a', { class: 'big', target: '_blank', rel: 'noopener' }, 'Dropboxを開いて許可する');
  const code = h('input', { class: 'input', placeholder: 'Dropboxに出たコード', 'aria-label': 'Dropboxに出たコード', autocapitalize: 'off', autocorrect: 'off', autocomplete: 'off', spellcheck: 'false' });
  const connect = h('button', { class: 'big pink' }, 'つなぐ');
  const update = () => {
    const appKey = key.value.trim();
    pending.appKey = appKey;
    store.setMeta('pendingLogin', pending);
    link.setAttribute('aria-disabled', String(!appKey));
    if (appKey) {
      link.href = 'https://www.dropbox.com/oauth2/authorize?' + new URLSearchParams({
        client_id: appKey, response_type: 'code', token_access_type: 'offline', code_challenge: challenge, code_challenge_method: 'S256' });
    } else link.removeAttribute('href');
  };
  key.addEventListener('input', update);
  update();
  connect.addEventListener('click', async () => {
    const appKey = key.value.trim(), value = code.value.trim();
    if (!appKey || !value) { toast('App keyとコードを入れてください'); return; }
    connect.disabled = true;
    try {
      const result = await Dropbox.exchangeCode(appKey, value, pending.verifier);
      auth = { appKey, refreshToken: result.refresh_token };
      api.token = null;
      await store.setMeta('auth', auth);
      await store.setMeta('pendingLogin', null);
      syncState.problem = '';
      d.close2();
      sync(true);
    } catch (e) {
      toast(e instanceof TypeError ? '圏外のようです' : 'つなげませんでした。コードを取り直して、もう一度お試しください');
      connect.disabled = false;
    }
  });
  const d = sheet('Dropboxとつなぐ',
    h('p', { class: 'step' }, '1. App keyを貼り付ける'), key,
    h('p', { class: 'step' }, '2. 許可して、出たコードをコピーする'), h('div', { class: 'actions' }, link),
    h('p', { class: 'step' }, '3. コードをここに貼り付ける'), code,
    h('div', { class: 'actions' }, connect));
}

function openSettings() {
  const d = sheet('Dropboxの接続',
    h('p', {}, statusText()),
    row('sync', '最初から全部読み直す', () => { d.close2(); lib.cursor = null; sync(true); }),
    row('close', 'このiPhoneの接続を切る', () => {
      d.close2();
      const waiting = lib.pendingCount;
      confirmSheet('接続を切りますか？', (waiting ? `まだ同期していないものが${waiting}件あり、消えてしまいます。先に同期してください。` : 'このiPhoneの中の控えを消します。') + 'Dropboxのメモは消えません。', '切る', async () => {
        const appKey = auth.appKey;
        await lib.running?.catch(() => {});
        await store.clear();
        await store.setMeta('auth', { appKey });
        location.reload();
      });
    }, { danger: true }));
}

// ---------- 起動と、画面の出入り ----------

// キーボードが出たときに見えている範囲を測る。innerHeightはiPhoneだと途中で変わるので、
// 画面いっぱいに置いた見えない板の高さと比べる
const viewport = window.visualViewport;
const probe = h('div', { id: 'probe', 'aria-hidden': 'true' });
document.body.append(probe);
function fit() {
  if (!viewport || viewport.scale > 1.01) return;
  const full = probe.offsetHeight, top = Math.max(0, viewport.offsetTop);
  const root = document.documentElement;
  root.classList.toggle('keyboard', full - viewport.height > 120);
  root.style.setProperty('--vh', viewport.height + 'px');
  root.style.setProperty('--vt', top + 'px');
  root.style.setProperty('--kb', Math.max(0, full - top - viewport.height) + 'px');
}
// iPhoneは知らせが遅れたり届かなかったりするので、少しの間くり返し測る
const fitAgain = () => { for (const wait of [0, 60, 160, 320, 520, 800]) setTimeout(fit, wait); };
viewport?.addEventListener('resize', fit);
viewport?.addEventListener('scroll', fit);
document.addEventListener('focusin', fitAgain);
document.addEventListener('focusout', () => {
  fitAgain();
  setTimeout(() => { if (!document.activeElement?.matches('input, textarea')) window.scrollTo(0, 0); }, 120);
});
fit();

document.addEventListener('visibilitychange', () => { if (document.hidden) { flush(); sync(); } else sync(); });
window.addEventListener('pagehide', flush);
window.addEventListener('online', () => sync());
let lastWidth = innerWidth;
window.addEventListener('resize', () => { if (innerWidth !== lastWidth) { lastWidth = innerWidth; draw(); } });
setInterval(() => { if (!document.hidden && !lib.running) sync(); }, 30000);

drawList();
if (auth.refreshToken) sync();
else if (await store.getMeta('pendingLogin')) openConnect();
if ('serviceWorker' in navigator) {
  // 新しい版が届いたら、作業中でなければその場で切り替える
  const hadController = Boolean(navigator.serviceWorker.controller);
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!hadController) return;
    if (!ed && !document.querySelector('dialog')) location.reload();
    else toast('新しい版が届きました。次に開いたときに切り替わります');
  });
  navigator.serviceWorker.register('sw.js').then((reg) => {
    document.addEventListener('visibilitychange', () => { if (!document.hidden) reg.update().catch(() => {}); });
  }).catch(() => {});
}
