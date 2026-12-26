// 走り書きネタ帳: メモの読み書きと同期（画面には触らない部分）

// ---------- メモの書式（Mac版と同じ形） ----------

export function cleanTag(text) {
  return text.replaceAll('#', '').split(/\s+/).filter(Boolean).join('-');
}

function quote(text) {
  return '"' + text.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('\n', ' ') + '"';
}

function unquote(text) {
  const t = text.trim();
  if (t.length < 2) return t;
  if (t.startsWith("'") && t.endsWith("'")) return t.slice(1, -1).replaceAll("''", "'");
  if (!(t.startsWith('"') && t.endsWith('"'))) return t;
  return t.slice(1, -1).replace(/\\([\s\S])/g, '$1');
}

export function emptyMemo() {
  return { title: '', body: '', tags: [], pinned: false, archived: false, other: [] };
}

export function parseMemo(raw) {
  const memo = emptyMemo();
  const text = raw.replaceAll('\r\n', '\n');
  const lines = text.split('\n');
  const end = lines[0] === '---' ? lines.indexOf('---', 1) : -1;
  if (end < 0) { memo.body = text; return memo; }
  memo.body = lines.slice(end + 1).join('\n');
  const valueOf = (key, line) => (line.startsWith(key + ':') ? line.slice(key.length + 1).trim() : null);
  let i = 1;
  while (i < end) {
    const line = lines[i++];
    let v;
    if ((v = valueOf('title', line)) !== null) memo.title = unquote(v);
    else if ((v = valueOf('pinned', line)) !== null) memo.pinned = v === 'true';
    else if ((v = valueOf('archived', line)) !== null) memo.archived = v === 'true';
    else if ((v = valueOf('tags', line)) !== null) {
      let found = [];
      if (v === '') {
        while (i < end && lines[i].trim().startsWith('-')) found.push(lines[i++].trim().slice(1));
      } else {
        found = v.replace(/^[[\]]+|[[\]]+$/g, '').split(',');
      }
      for (const tag of found.map((x) => cleanTag(unquote(x)))) {
        if (tag && !memo.tags.includes(tag)) memo.tags.push(tag);
      }
    } else memo.other.push(line);
  }
  return memo;
}

export function renderMemo(memo) {
  const lines = [];
  if (memo.title) lines.push('title: ' + quote(memo.title));
  if (memo.tags.length) {
    lines.push('tags:');
    for (const tag of memo.tags) lines.push('  - ' + quote(tag));
  }
  if (memo.pinned) lines.push('pinned: true');
  if (memo.archived) lines.push('archived: true');
  lines.push(...memo.other);
  if (!lines.length && !memo.body.startsWith('---')) return memo.body;
  return ['---', ...lines, '---', memo.body].join('\n');
}

// ---------- マークダウン ----------

export function markdownLines(body) {
  const result = [];
  let gap = false;
  body.split('\n').forEach((raw, id) => {
    const line = raw.trim();
    if (!line) { gap = true; return; }
    const spaces = [...raw.match(/^[ \t]*/)[0]].reduce((n, c) => n + (c === '\t' ? 2 : 1), 0);
    result.push({ id, indent: Math.min(spaces >> 1, 4), gap, ...classify(line) });
    gap = false;
  });
  return result;
}

function classify(line) {
  let m;
  if (line === '---' || line === '***') return { kind: 'divider', text: '' };
  if ((m = /^(#{1,6}) +(.*)$/.exec(line))) return { kind: 'heading', level: m[1].length, text: m[2] };
  if (line.startsWith('>')) return { kind: 'quote', text: line.slice(1).trim() };
  if ((m = /^[-*+] \[( |x)\](.*)$/i.exec(line))) return { kind: 'todo', done: m[1] !== ' ', text: m[2].trim() };
  if ((m = /^[-*+] (.*)$/.exec(line))) return { kind: 'bullet', text: m[1] };
  if ((m = /^(\d+\.) (.*)$/.exec(line))) return { kind: 'number', mark: m[1], text: m[2] };
  return { kind: 'paragraph', text: line };
}

export function toggleTodo(body, index) {
  const lines = body.split('\n');
  if (lines[index] === undefined) return body;
  lines[index] = lines[index].includes('[ ]')
    ? lines[index].replace('[ ]', '[x]')
    : lines[index].replace(/\[x\]/i, '[ ]');
  return lines.join('\n');
}

export function previewText(body) {
  const out = [];
  for (const line of markdownLines(body)) {
    const text = line.text.replaceAll('**', '');
    if (line.kind === 'divider') continue;
    out.push(line.kind === 'bullet' || line.kind === 'todo' ? '・' + text
      : line.kind === 'number' ? line.mark + ' ' + text : text);
    if (out.length === 8) break;
  }
  return out.join('\n').slice(0, 180);
}

// ---------- ファイル名 ----------

export function newFileName(now = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  const rand = crypto.randomUUID().slice(0, 4).toUpperCase();
  return `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}-` +
    `${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}-${rand}.md`;
}

export function cleanFolderName(name) {
  return name.trim().replaceAll('/', '／').replaceAll('\\', '＼').replaceAll(':', '：').replace(/^\.+/, '').trim();
}

const lower = (path) => path.normalize('NFC').toLowerCase();
const isInside = (path, parent) => path === parent || path.startsWith(parent + '/');

// ---------- Dropbox ----------

export class ApiError extends Error {
  constructor(status, summary) { super(summary || String(status)); this.status = status; this.summary = summary || ''; }
}

export class Dropbox {
  // auth: { appKey, refreshToken } を返す関数。fetchは検査のとき差し替える
  constructor(getAuth, fetchFn = (...a) => fetch(...a)) {
    this.getAuth = getAuth;
    this.fetch = fetchFn;
    this.token = null;
    this.expires = 0;
  }

  static async exchangeCode(appKey, code, verifier, fetchFn = (...a) => fetch(...a)) {
    const res = await fetchFn('https://api.dropboxapi.com/oauth2/token', {
      method: 'POST',
      body: new URLSearchParams({ grant_type: 'authorization_code', code, client_id: appKey, code_verifier: verifier }),
    });
    if (!res.ok) throw new ApiError(res.status, await res.text());
    return res.json();
  }

  async accessToken() {
    if (this.token && Date.now() < this.expires) return this.token;
    const { appKey, refreshToken } = this.getAuth();
    const res = await this.fetch('https://api.dropboxapi.com/oauth2/token', {
      method: 'POST',
      body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refreshToken, client_id: appKey }),
    });
    if (!res.ok) throw new ApiError(res.status === 400 ? 401 : res.status, 'login');
    const data = await res.json();
    this.token = data.access_token;
    this.expires = Date.now() + (data.expires_in - 300) * 1000;
    return this.token;
  }

  async request(url, headers, body) {
    for (let attempt = 0; ; attempt++) {
      const token = await this.accessToken();
      const res = await this.fetch(url, { method: 'POST', headers: { Authorization: 'Bearer ' + token, ...headers }, body });
      if (res.ok) return res;
      if (res.status === 401 && attempt === 0) { this.token = null; continue; }
      if ((res.status === 429 || res.status >= 500) && attempt < 4) {
        const wait = Number(res.headers.get('Retry-After')) || 2 ** attempt;
        await new Promise((r) => setTimeout(r, Math.min(wait, 20) * 1000));
        continue;
      }
      const text = await res.text();
      let summary = text;
      try { summary = JSON.parse(text).error_summary || text; } catch { /* 文字のまま使う */ }
      throw new ApiError(res.status, summary);
    }
  }

  async rpc(name, args) {
    const res = await this.request('https://api.dropboxapi.com/2/' + name, { 'Content-Type': 'application/json' }, JSON.stringify(args));
    return res.json();
  }

  // ヘッダーには英数字しか入れられないので、日本語を\u形式にする
  static headerJson(args) {
    return JSON.stringify(args).replace(/[\u007f-\uffff]/g, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
  }

  listFolder() { return this.rpc('files/list_folder', { path: '', recursive: true, limit: 1000 }); }
  listContinue(cursor) { return this.rpc('files/list_folder/continue', { cursor }); }
  createFolder(path) { return this.rpc('files/create_folder_v2', { path, autorename: false }); }
  async move(from, to, autorename) {
    return (await this.rpc('files/move_v2', { from_path: from, to_path: to, autorename })).metadata;
  }
  remove(path, rev) { return this.rpc('files/delete_v2', rev ? { path, parent_rev: rev } : { path }); }

  async download(rev) {
    const res = await this.request('https://content.dropboxapi.com/2/files/download', { 'Dropbox-API-Arg': Dropbox.headerJson({ path: 'rev:' + rev }) });
    return res.text();
  }

  async upload(path, text, rev, date) {
    const args = {
      path,
      mode: rev ? { '.tag': 'update', update: rev } : { '.tag': 'add' },
      autorename: true,
      mute: true,
      client_modified: new Date(date).toISOString().slice(0, 19) + 'Z',
    };
    const res = await this.request('https://content.dropboxapi.com/2/files/upload',
      { 'Dropbox-API-Arg': Dropbox.headerJson(args), 'Content-Type': 'application/octet-stream' }, new TextEncoder().encode(text));
    return res.json();
  }
}

// ---------- 手元のメモと同期 ----------
//
// rec = { id, folder, file, text, date, deleted,   … 手元の今の姿
//         path, rev, hash, base }                  … 最後に同期したときのDropbox側の姿

const FORMAT = 2;

export class Library {
  constructor(store, api, onChange = () => {}) {
    this.store = store;          // { loadAll, put, remove, getMeta, setMeta }
    this.api = api;
    this.onChange = onChange;
    this.recs = new Map();
    this.folders = [];
    this.newFolders = [];        // まだDropboxに作っていないフォルダ
    this.cursor = null;
    this.running = null;
  }

  async load() {
    for (const rec of await this.store.loadAll()) this.recs.set(rec.id, rec);
    const meta = (await this.store.getMeta('library')) || {};
    this.folders = meta.folders || [];
    this.newFolders = meta.newFolders || [];
    this.cursor = meta.format === FORMAT ? meta.cursor || null : null;   // 読む種類が増えたら、最初から見直す
  }

  saveMeta() {
    return this.store.setMeta('library', { folders: this.folders, newFolders: this.newFolders, cursor: this.cursor, format: FORMAT });
  }

  parsed(rec) {
    if (rec.cacheText !== rec.text) {
      Object.defineProperty(rec, 'cache', { value: parseMemo(rec.text), writable: true, configurable: true });
      Object.defineProperty(rec, 'cacheText', { value: rec.text, writable: true, configurable: true });
    }
    return rec.cache;
  }

  target(rec) { return '/' + (rec.folder ? rec.folder + '/' : '') + rec.file; }

  isDirty(rec) {
    return rec.deleted || !rec.path || rec.text !== rec.base || this.target(rec) !== rec.path;
  }

  get pendingCount() {
    return [...this.recs.values()].filter((r) => this.isDirty(r)).length + this.newFolders.length;
  }

  get active() { return [...this.recs.values()].filter((r) => !r.deleted); }

  get allFolders() {
    const set = new Set([...this.folders, ...this.newFolders]);
    for (const rec of this.active) {
      const parts = rec.folder ? rec.folder.split('/') : [];
      parts.forEach((_, i) => set.add(parts.slice(0, i + 1).join('/')));
    }
    return [...set].sort((a, b) => {
      const x = a.split('/'), y = b.split('/');
      for (let i = 0; i < Math.min(x.length, y.length); i++) {
        const c = x[i].localeCompare(y[i], 'ja', { numeric: true });
        if (c) return c;
      }
      return x.length - y.length;
    });
  }

  create(folder = '') {
    return { id: crypto.randomUUID(), folder, file: newFileName(), text: '', date: Date.now(), deleted: false, path: null, rev: null, hash: null, base: '' };
  }

  put(rec) {
    this.recs.set(rec.id, rec);
    return this.store.put(rec);
  }

  drop(rec) {
    this.recs.delete(rec.id);
    return this.store.remove(rec.id);
  }

  delete(rec) {
    if (!rec.path && !this.running) return this.drop(rec);   // 送信中なら、送り終えてから消す
    rec.deleted = true;
    return this.put(rec);
  }

  async addFolder(path) {
    if (this.allFolders.some((f) => lower(f) === lower(path))) throw new Error('同じ名前のフォルダがあります。');
    this.newFolders.push(path);
    await this.saveMeta();
  }

  // 同時に2つ走らせない。走っている間に頼まれたら、終わったあとにもう一度走る
  sync() {
    if (this.running) { this.again = true; return this.running; }
    this.running = (async () => {
      try {
        do {
          this.again = false;
          await this.push();
          await this.pull();
        } while (this.again);
      } finally {
        this.running = null;
      }
    })();
    return this.running;
  }

  async push() {
    for (const path of [...this.newFolders]) {
      try {
        await this.api.createFolder('/' + path);
      } catch (e) {
        if (!(e.status === 409 && e.summary.includes('conflict'))) throw e;
      }
      this.newFolders = this.newFolders.filter((f) => f !== path);
      if (!this.folders.includes(path)) this.folders.push(path);
      await this.saveMeta();
    }
    for (const rec of [...this.recs.values()]) {
      // 送っている間に手元から消えたものは飛ばす
      if (this.recs.has(rec.id) && this.isDirty(rec)) await this.pushOne(rec);
    }
  }

  async pushOne(rec) {
    if (rec.deleted) {
      try {
        if (rec.path) await this.api.remove(rec.path, rec.rev);
      } catch (e) {
        // もう無い、または別の端末で書き換わっている。後者はこのあと読み込みで戻ってくる
        if (e.status !== 409) throw e;
      }
      await this.drop(rec);
      return;
    }

    const { folder, file, text } = rec;
    const adopt = async (meta) => {
      await this.releasePath(meta.path_display, rec);
      rec.path = meta.path_display;
      rec.rev = meta.rev;
      if (rec.folder === folder && rec.file === file) this.setPlace(rec, meta.path_display);
    };

    if (rec.path && this.target(rec) !== rec.path) {
      try {
        const meta = await this.api.move(rec.path, this.target(rec), true);
        await adopt(meta);
        // 移した中身が知っているものと違えば、別の端末で書き換わっている。読み込みで受け取り直す
        if (meta.content_hash !== rec.hash) rec.rev = null;
        await this.store.put(rec);
      } catch (e) {
        if (!(e.status === 409 && e.summary.includes('not_found'))) throw e;
        rec.path = null;
        rec.rev = null;
      }
    }
    if (!rec.path || text !== rec.base) {
      const target = '/' + (folder ? folder + '/' : '') + file;
      const meta = await this.api.upload(rec.path || target, text, rec.rev, rec.date);
      await adopt(meta);
      rec.base = text;
      rec.hash = meta.content_hash;
    }
    await this.store.put(rec);
    this.onChange();
  }

  // 同じファイルを指すメモが手元に2つできないようにする
  async releasePath(path, owner) {
    for (const other of [...this.recs.values()]) {
      if (other === owner || !other.path || lower(other.path) !== lower(path)) continue;
      await this.goneRemotely(other);
    }
  }

  setPlace(rec, path) {
    const parts = path.slice(1).split('/');
    rec.file = parts.pop();
    rec.folder = parts.join('/');
  }

  async pull() {
    let page, isFull = !this.cursor;
    const entries = [];
    try {
      page = isFull ? await this.api.listFolder() : await this.api.listContinue(this.cursor);
      entries.push(...page.entries);
      while (page.has_more) {
        page = await this.api.listContinue(page.cursor);
        entries.push(...page.entries);
      }
    } catch (e) {
      if (!(e.status === 409 && e.summary.includes('reset'))) throw e;
      this.cursor = null;
      return this.pull();
    }

    let folders = isFull ? [] : [...this.folders];
    const wanted = new Map();
    const seen = new Set();
    for (const entry of entries) {
      const key = lower(entry.path_lower);
      if (entry['.tag'] === 'deleted') {
        for (const k of [...wanted.keys()]) if (isInside(k, key)) wanted.delete(k);
        folders = folders.filter((f) => !isInside(lower('/' + f), key));
        for (const rec of [...this.recs.values()]) {
          if (rec.path && isInside(lower(rec.path), key)) await this.goneRemotely(rec);
        }
      } else if (entry['.tag'] === 'folder') {
        const path = entry.path_display.slice(1);
        if (!path.split('/').some((p) => p.startsWith('.')) && !folders.includes(path)) folders.push(path);
      } else if (/\.(md|txt)$/.test(key) && !key.includes('/.') && entry.size < 2e6) {
        seen.add(key);
        const rec = this.byPath(key);
        if (rec && rec.rev === entry.rev) wanted.delete(key); else wanted.set(key, entry);
      }
    }
    if (isFull) {
      for (const rec of [...this.recs.values()]) {
        if (rec.path && !seen.has(lower(rec.path))) await this.goneRemotely(rec);
      }
    }
    this.folders = folders;

    const queue = [...wanted.values()];
    const worker = async () => {
      for (let entry; (entry = queue.shift());) await this.receive(entry, await this.api.download(entry.rev));
    };
    // 1つ失敗しても、ほかの受け取りが終わるまで待つ（途中のものが後から上書きしないように）
    const results = await Promise.allSettled(Array.from({ length: 6 }, worker));
    const failed = results.find((r) => r.status === 'rejected');
    if (failed) throw failed.reason;

    this.cursor = page.cursor;      // 全部受け取れてから進める
    await this.saveMeta();
    this.onChange();
  }

  byPath(key) {
    for (const rec of this.recs.values()) if (rec.path && lower(rec.path) === key) return rec;
    return null;
  }

  async goneRemotely(rec) {
    const wasDirty = this.isDirty(rec) && !rec.deleted;
    rec.path = null;
    rec.rev = null;
    if (wasDirty) await this.store.put(rec);   // 手元で書き足していたら残し、次に送り直す
    else await this.drop(rec);
  }

  async receive(entry, text) {
    let rec = this.byPath(lower(entry.path_lower));
    const date = Date.parse(entry.client_modified) || Date.now();
    if (rec && this.isDirty(rec) && !rec.deleted && rec.text !== text) {
      // 両方で書き換わっていた。手元のほうを別のメモに分けて、どちらも残す
      rec.path = null;
      rec.rev = null;
      rec.file = rec.file.replace(/\.(md|txt)$/i, '') + '-手元の版.md';
      await this.store.put(rec);
      rec = null;
    }
    if (!rec) rec = this.create();
    const wasMoved = rec.path && this.target(rec) !== rec.path;
    Object.assign(rec, { text, base: text, date, path: entry.path_display, rev: entry.rev, hash: entry.content_hash, deleted: false });
    if (!wasMoved) this.setPlace(rec, entry.path_display);
    await this.put(rec);
  }

  // フォルダの名前変更と削除は、つながっているときだけ
  async renameFolder(from, to) {
    await this.sync();
    await this.api.move('/' + from, '/' + to, false);
    this.cursor = null;
    for (const rec of this.recs.values()) {
      if (rec.path && isInside(lower(rec.path), lower('/' + from))) {
        rec.path = '/' + to + rec.path.slice(from.length + 1);
        if (isInside(rec.folder, from)) rec.folder = to + rec.folder.slice(from.length);
        await this.store.put(rec);
      }
    }
    await this.sync();
  }

  async deleteEmptyFolder(path) {
    await this.sync();
    if (this.active.some((r) => isInside(r.folder, path)) || this.allFolders.some((f) => f.startsWith(path + '/'))) {
      throw new Error('中にネタやフォルダがあるので、削除しませんでした。');
    }
    await this.api.remove('/' + path);
    await this.sync();
  }
}
