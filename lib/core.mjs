// Multigit 的核心：仓库、工作副本，以及提交、合并、同步三个算法。
//
// 存储全部放在 <项目根>/.multigit/ 下：
//   repo.git/        裸 git 仓库。主线是 refs/heads/main，每个提交只改动它列出的文件。
//   config.json      单元、共用文件等规则。
//   ws/<名字>.json   每个工作副本的状态，只有这个工作副本自己的进程会写。
//
// 其余状态都从 git 里派生：第 N 个版本在 refs/mg/v/N，子 session 排着的提交在 refs/mg/ws/<名字>，
// 哪些提交已经合进主线，记在主线提交说明末尾的 Mg-Landed 行里。
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { Git, EMPTY_BLOB } from './git.mjs';

export class MgError extends Error {}

const DIR = '.multigit';
const MAIN = 'refs/heads/main';
const CONFLICT_MARK = /^<{7}( |$)/m;
export const DEFAULT_IGNORE = ['**/__pycache__/**', '**/*.pyc', '**/node_modules/**', '**/.DS_Store', '**/Thumbs.db'];

// ---------- 小工具 ----------

function globToRegex(glob) {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') {
        if (glob[i + 2] === '/') { re += '(?:.*/)?'; i += 2; } else { re += '.*'; i += 1; }
      } else re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}

function matcher(globs) {
  const res = (globs || []).map(globToRegex);
  return (p) => res.some((r) => r.test(p));
}

const toPosix = (p) => p.split(path.sep).join('/');

// 解开符号链接后的真实路径。文件还不存在时，解开它所在的目录
function real(p) {
  try { return fs.realpathSync.native(p); } catch {
    const d = path.dirname(p);
    return d === p ? p : path.join(real(d), path.basename(p));
  }
}

function relPlain(parent, child) {
  const rel = path.relative(parent, child);
  if (rel === '') return '';
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return null;
  return toPosix(rel);
}

// child 在 parent 里面时返回相对路径（用 / 分隔），否则返回 null。
// 字面上不在里面时再按真实路径比一次：macOS 的 /var 是 /private/var 的链接，
// 进程的当前目录是解开后的路径，状态里记的可能是链接路径
function relInside(parent, child) {
  const r = relPlain(parent, child);
  return r !== null ? r : relPlain(real(parent), real(child));
}

function listDir(dir) {
  try { return fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; }
}

function walk(dir, rel = '', out = []) {
  for (const e of listDir(path.join(dir, rel))) {
    if (e.name === DIR || e.name === '.git') continue;
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) walk(dir, r, out);
    else if (e.isFile()) out.push(r);
  }
  return out;
}

// 删掉一个目录下所有空的子目录（连同它自己，如果空了），返回剩下的文件数
function removeEmptyDirs(dir) {
  let left = 0;
  for (const e of listDir(dir)) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) left += removeEmptyDirs(p);
    else left++;
  }
  if (!left) { try { fs.rmdirSync(dir); } catch { /* 删不掉就留着 */ } }
  return left;
}

// 按通配符逐段展开，只进入可能匹配的目录。项目里可能有几十万个无关文件，不能整个遍历。
function expandGlob(root, glob) {
  const segs = glob.split('/').filter(Boolean);
  const out = [];
  const join = (a, b) => (a ? `${a}/${b}` : b);
  const rec = (dirRel, i) => {
    if (i >= segs.length) return;
    const seg = segs[i];
    const last = i === segs.length - 1;
    const here = path.join(root, dirRel);
    if (seg === '**') {
      if (last) { for (const r of walk(here)) out.push(join(dirRel, r)); return; }
      rec(dirRel, i + 1);
      for (const e of listDir(here)) {
        if (e.isDirectory() && e.name !== DIR && e.name !== '.git') rec(join(dirRel, e.name), i);
      }
      return;
    }
    if (!/[*?]/.test(seg)) {
      let st;
      try { st = fs.statSync(path.join(here, seg)); } catch { return; }
      if (last) { if (st.isFile()) out.push(join(dirRel, seg)); } else if (st.isDirectory()) rec(join(dirRel, seg), i + 1);
      return;
    }
    const re = globToRegex(seg);
    for (const e of listDir(here)) {
      if (!re.test(e.name) || e.name === DIR || e.name === '.git') continue;
      if (last) { if (e.isFile()) out.push(join(dirRel, e.name)); } else if (e.isDirectory()) rec(join(dirRel, e.name), i + 1);
    }
  };
  rec('', 0);
  return out;
}

// Windows 上别的进程正开着一个文件时（另一个 session 在读它，或者杀毒软件在扫），读它、对它改名都可能失败一下
const BUSY = ['EPERM', 'EBUSY', 'EACCES'];
const nap = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function readJson(file) {
  for (let i = 0; ; i++) {
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (e) {
      if (i >= 15 || !BUSY.includes(e.code)) throw e;
      nap(10);
    }
  }
}

function writeJsonAtomic(file, data) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 1));
  // 改名要重试。实测：三个进程不停地读同一个文件时，不重试的改名六成会报 EPERM。
  // 在这里失败代价不小：提交可能已经进了主线，调用的人却只收到一段内部错误
  for (let i = 0; ; i++) {
    try {
      fs.renameSync(tmp, file);
      return;
    } catch (e) {
      if (i < 40 && BUSY.includes(e.code)) { nap(5 + i); continue; }
      try { fs.unlinkSync(tmp); } catch { /* 不要紧 */ }
      if (BUSY.includes(e.code)) throw new MgError(`写不进 ${file}：它一直被别的程序占着（${e.code}）。稍后把这一步再做一遍。`);
      throw e;
    }
  }
}

function parseBody(body) {
  const lines = body.replace(/\r/g, '').split('\n');
  const meta = { subject: (lines[0] || '').trim(), version: null, workspace: null, landed: [], bases: new Map(), takes: new Map() };
  for (const l of lines) {
    if (l.startsWith('Mg-Version: ')) meta.version = Number(l.slice(12));
    else if (l.startsWith('Mg-Workspace: ')) meta.workspace = l.slice(14).trim();
    else if (l.startsWith('Mg-Landed: ')) {
      const [ws, p, blob] = l.slice(11).split('\t');
      meta.landed.push({ ws, path: p, blob });
    } else if (l.startsWith('Mg-Base: ')) {
      // 第四栏：这次提交叠在这个 session 之前哪次还排着的提交上（'-' 是没有叠；0.1 的记录没有这一栏）
      const [p, commit, blob, stacked] = l.slice(9).split('\t');
      meta.bases.set(p, { commit: commit === '-' ? null : commit, blob: blob === '-' ? null : blob, stacked: stacked === undefined ? undefined : stacked === '-' ? null : stacked });
    } else if (l.startsWith('Mg-Takes: ')) {
      const [ws, p, blob, base, commit] = l.slice(10).split('\t');
      if (!meta.takes.has(p)) meta.takes.set(p, []);
      meta.takes.get(p).push({ ws, blob, base: base && base !== '-' ? base : null, commit: commit && commit !== '-' ? commit : null });
    }
  }
  // 提交说明正文：去掉第一行和末尾的记录行
  meta.text = lines.filter((l) => !/^Mg-[A-Za-z]+: /.test(l)).join('\n').trim();
  return meta;
}

function isBinary(buf) {
  return buf.subarray(0, 8000).includes(0);
}

// 把一次改动（起点 → 新版本）切成块，用 git diff 带一行上下文的分法：相隔不超过两行的改动算一块。
// 每块记着它在起点和新版本里各占哪几行（含上下文），挑块时按行号整段替换
function parseHunks(diffText) {
  const hunks = [];
  let cur = null;
  for (const line of diffText.split('\n')) {
    const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (m) {
      cur = { os: Number(m[1]), oc: m[2] === undefined ? 1 : Number(m[2]), ns: Number(m[3]), nc: m[4] === undefined ? 1 : Number(m[4]), header: line, lines: [] };
      hunks.push(cur);
    } else if (cur && /^[ +\-\\]/.test(line)) cur.lines.push(line);
  }
  return hunks;
}

// 在起点上只套用挑中的几块，得到「只含这几块改动」的版本。按字节处理，换行符和编码原样保留
function applyHunks(baseBuf, newBuf, picked) {
  const split = (buf) => buf.toString('latin1').split(/(?<=\n)/).filter((l, i, a) => l !== '' || a.length === 1);
  const base = split(baseBuf);
  const next = split(newBuf);
  // 从后往前换，前面的行号不受影响。一块没有旧行时（纯新增），它的行号是「插在第几行之后」
  for (const h of [...picked].sort((a, b) => b.os - a.os)) {
    const oi = h.oc === 0 ? h.os : h.os - 1;
    const ni = h.nc === 0 ? h.ns : h.ns - 1;
    base.splice(oi, h.oc, ...next.slice(ni, ni + h.nc));
  }
  return Buffer.from(base.join(''), 'latin1');
}

function conflictRanges(buf) {
  const out = [];
  let start = null;
  buf.toString('utf8').split('\n').forEach((l, i) => {
    if (l.startsWith('<<<<<<<')) start = i + 1;
    else if (l.startsWith('>>>>>>>') && start !== null) { out.push([start, i + 1]); start = null; }
  });
  return out;
}

const landedKey = (ws, p, blob) => `${ws}\t${p}\t${blob}`;
// 没有主 session 时没有排队，也就没有合并和放弃的记录
const NO_HISTORY = { landed: () => ({ hit: false }), dropped: () => false };

// 提交说明是别人给的文字。里面如果有一行长得像我们自己的记录行，前面垫一个空格，
// 这样读历史的时候不会把它当成真的记录。
const safeMessage = (m) => m.trim().split(/\r?\n/).map((l) => (l.startsWith('Mg-') ? ` ${l}` : l)).join('\n');

// 记录行用制表符分栏、一行一条，所以路径里不能有这两种字符
function checkPath(p) {
  if (/[\t\r\n]/.test(p)) throw new MgError(`文件名里不能有制表符或换行：${JSON.stringify(p)}`);
  return p;
}

// ---------- 仓库 ----------

export class Repo {
  constructor(root) {
    this.root = root;
    this.dir = path.join(root, DIR);
    this.git = new Git(path.join(this.dir, 'repo.git'));
    this._blobs = new Map();
    this._beforeCas = null; // 只给测试用：在移动主线指针之前插入动作
    this.reload();
  }

  reload() {
    this.config = readJson(path.join(this.dir, 'config.json'));
    // 不进版本的文件：几种缓存永远不要，再加上配置里的 ignore。
    // 真实项目里共用规则 Case/** 匹配到了一百多个 .pyc，每次 status 都报「共用文件有改动未提交」
    this.isIgnored = matcher([...DEFAULT_IGNORE, ...(this.config.ignore || [])]);
    const shared = matcher(this.config.shared);
    this.isShared = (p) => shared(p) && !this.isIgnored(p);
    this.isUnion = matcher(this.config.union);
  }

  saveConfig() {
    writeJsonAtomic(path.join(this.dir, 'config.json'), this.config);
  }

  static find(start) {
    let d = path.resolve(start);
    for (;;) {
      if (fs.existsSync(path.join(d, DIR, 'config.json'))) return new Repo(d);
      const up = path.dirname(d);
      if (up === d) throw new MgError(`这里还没有 multigit 仓库（从 ${start} 往上都没找到 ${DIR}）。先在项目根目录运行 mg init。`);
      d = up;
    }
  }

  static init(root, opts = {}) {
    root = path.resolve(root);
    const dir = path.join(root, DIR);
    if (fs.existsSync(path.join(dir, 'config.json'))) throw new MgError(`${root} 已经是 multigit 仓库`);
    const units = opts.units || { default: { prefix: '', include: ['**'], workdir: 'work' } };
    const config = { version: 1, lead: !!opts.lead, units, shared: opts.shared || [], union: opts.union || [], ignore: opts.ignore || [] };
    fs.mkdirSync(path.join(dir, 'ws'), { recursive: true });
    Git.initBare(path.join(dir, 'repo.git'));
    writeJsonAtomic(path.join(dir, 'config.json'), config);
    const repo = new Repo(root);
    repo.git.hashBuffer(Buffer.alloc(0)); // 三方合并里「没有起点」时要用到空文件
    const items = [];
    for (const name of Object.keys(units)) {
      const u = repo.unit(name);
      // 默认从 prefix 指的目录导入；写了 from 就从那个目录导入，prefix 只作主线里的路径名
      const fromDir = units[name].from ? path.resolve(root, units[name].from) : path.join(root, u.prefix);
      if (units[name].from && !fs.existsSync(fromDir)) throw new MgError(`要导入的目录不存在：${fromDir}`);
      for (const [rel, blob] of repo.scanDir(fromDir, u)) {
        items.push({ path: repo.mainPath(u, rel), mine: blob, force: true });
      }
    }
    const taken = new Set(items.map((i) => i.path));
    for (const [p, blob] of repo.scanShared()) {
      if (!taken.has(p)) items.push({ path: p, mine: blob, force: true });
    }
    const res = repo.land({ items, author: opts.author || 'init', message: opts.message || '导入现有文件', allowEmpty: true });
    return { repo, version: res.version, files: items.length };
  }

  // 单元：一组每个 session 各有一份的文件。prefix 是它在主线里的路径前缀，workdir 是放工作副本的目录。
  unit(name) {
    const u = this.config.units[name];
    if (!u) throw new MgError(`没有名为 ${name} 的单元。可选：${Object.keys(this.config.units).join('、')}`);
    const prefix = (u.prefix || '').replace(/^\/+|\/+$/g, '');
    const exclude = [...(u.exclude || [])];
    const wrel = path.posix.relative(prefix || '.', u.workdir);
    if (!wrel.startsWith('..')) exclude.push(`${wrel}/**`);
    const include = u.include && u.include.length ? u.include : ['**'];
    const inc = matcher(include);
    const exc = matcher(exclude);
    const mainPath = (rel) => (prefix ? `${prefix}/${rel}` : rel);
    return {
      name, prefix, workdir: u.workdir, include,
      match: (rel) => inc(rel) && !exc(rel) && !this.isIgnored(mainPath(rel)) && !this.isShared(mainPath(rel)),
    };
  }

  mainPath(u, rel) {
    return u.prefix ? `${u.prefix}/${rel}` : rel;
  }

  unitOfPath(p) {
    let best = null;
    for (const name of Object.keys(this.config.units)) {
      const u = this.unit(name);
      let rel = p;
      if (u.prefix) {
        if (!p.startsWith(`${u.prefix}/`)) continue;
        rel = p.slice(u.prefix.length + 1);
      }
      if (u.match(rel) && (!best || u.prefix.length > best.u.prefix.length)) best = { u, rel };
    }
    return best;
  }

  guessUnit(cwd) {
    const names = Object.keys(this.config.units);
    if (names.length === 1) return names[0];
    if (cwd) {
      const rel = relInside(this.root, path.resolve(cwd));
      if (rel !== null) {
        let best = null;
        for (const n of names) {
          const p = (this.config.units[n].prefix || '').replace(/^\/+|\/+$/g, '');
          if (p && (rel === p || rel.startsWith(`${p}/`)) && (!best || p.length > best.p.length)) best = { n, p };
        }
        if (best) return best.n;
      }
    }
    throw new MgError(`这个项目有多个单元（${names.join('、')}），请用 unit 参数指明要在哪一个里工作`);
  }

  tip() {
    return this.git.tip(MAIN);
  }

  version(commit) {
    return commit ? this.git.revCount(commit) : 0;
  }

  commitOfVersion(n) {
    const c = this.git.tip(`refs/mg/v/${n}`);
    if (c) return c;
    // 版本号的索引只是为了查得快。它丢了，就从主线历史里数出第 n 个提交。
    const T = this.tip();
    const total = this.version(T);
    if (!T || !Number.isInteger(n) || n < 1 || n > total) throw new MgError(`主线上没有 v${n}`);
    return this.git.text(['rev-list', '--max-count=1', `--skip=${total - n}`, T]);
  }

  // 某个 session 排着的第 n 次提交（s3#4）
  wsCommit(name, n) {
    const tip = this.git.tip(`refs/mg/ws/${name}`);
    if (!tip) throw new MgError(`${name} 没有排着的提交`);
    const total = this.git.revCount(tip);
    if (!Number.isInteger(n) || n < 1 || n > total) throw new MgError(`${name} 只有 ${total} 次提交，没有 ${name}#${n}`);
    return this.git.text(['rev-list', '--max-count=1', `--skip=${total - n}`, tip]);
  }

  // 某个提交里，一个单元的全部文件：Map 相对路径 -> blob
  unitTree(u, commit) {
    const map = new Map();
    if (!commit) return map;
    for (const [p, { blob }] of this.git.lsTree(commit, u.prefix ? [u.prefix] : undefined)) {
      const rel = u.prefix ? p.slice(u.prefix.length + 1) : p;
      if (u.match(rel)) map.set(rel, blob);
    }
    return map;
  }

  // 磁盘上一个目录里属于这个单元的文件：Map 相对路径 -> blob
  scanDir(absDir, u) {
    const rels = new Set();
    for (const g of u.include) {
      for (const r of expandGlob(absDir, g)) if (u.match(r)) rels.add(r);
    }
    const list = [...rels].sort();
    const hashes = this.hashFiles(list.map((r) => path.join(absDir, r)));
    return new Map(list.map((r, i) => [r, hashes[i]]));
  }

  // 算一批文件的 blob。MCP 进程是长驻的，同一批文件每次 status 都要算一遍：
  // 大小、修改时间都没变的直接用上次的结果。刚改过两秒以内的不信缓存，免得同一时刻的两次写入分不出来
  // 缓存一小时就作废：git 整理仓库时会删掉两周没被引用的对象，缓存里的 blob 不能比它活得久
  hashFiles(absPaths) {
    const cache = (this._hashCache ||= new Map());
    const now = Date.now();
    const out = new Array(absPaths.length).fill(null);
    const todo = []; // [下标, 文件信息]
    absPaths.forEach((f, i) => {
      let st = null;
      try { st = fs.statSync(f); } catch { /* 交给 git 去报错 */ }
      const c = st && cache.get(f);
      const fresh = c && now - c.at < 3600000 && c.at - st.mtimeMs > 2000;
      if (fresh && c.size === st.size && c.mtimeMs === st.mtimeMs && c.ctimeMs === st.ctimeMs) out[i] = c.blob;
      else todo.push([i, st]);
    });
    if (todo.length) {
      const hashes = this.git.hashFiles(todo.map(([i]) => absPaths[i]));
      todo.forEach(([i, st], k) => {
        out[i] = hashes[k];
        if (st) cache.set(absPaths[i], { size: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, blob: hashes[k], at: now });
      });
    }
    return out;
  }

  // 磁盘上的共用文件：Map 项目内路径 -> blob
  scanShared() {
    const rels = new Set();
    for (const g of this.config.shared || []) for (const r of expandGlob(this.root, g)) if (this.isShared(r)) rels.add(r);
    const list = [...rels].sort();
    const hashes = this.hashFiles(list.map((r) => path.join(this.root, r)));
    return new Map(list.map((r, i) => [r, hashes[i]]));
  }

  // 读过的文件内容留在内存里。MCP 进程是长驻的，攒到 64 MB 就清空重来
  blob(hash) {
    if (!this._blobs.has(hash)) {
      const buf = this.git.catBlob(hash);
      this._blobBytes = (this._blobBytes || 0) + buf.length;
      if (this._blobBytes > 64 * 1024 * 1024) { this._blobs.clear(); this._blobBytes = buf.length; }
      this._blobs.set(hash, buf);
    }
    return this._blobs.get(hash);
  }

  // 三方合并一个文件。mine / base / theirs 都是 blob 哈希，null 表示文件不存在。
  // kind: direct（对方没动）| same（两边一样）| theirs（我没动）| merged（自动合并）| conflict
  merge3(mine, base, theirs, { mine: lm = 'mine', theirs: lt = 'main', union = false } = {}) {
    if (theirs === base) return { blob: mine, kind: 'direct' };
    if (mine === theirs) return { blob: mine, kind: 'same' };
    if (mine === base) return { blob: theirs, kind: 'theirs' };
    if (mine === null) return { blob: theirs, kind: 'conflict', reason: 'deleted-here', conflicts: 1 };
    if (theirs === null) return { blob: mine, kind: 'conflict', reason: 'deleted-on-main', conflicts: 1 };
    if ([mine, theirs, base].filter(Boolean).some((h) => isBinary(this.blob(h)))) {
      return { blob: mine, kind: 'conflict', reason: 'binary', conflicts: 1 };
    }
    // 同样的三方合并结果总是一样的。主 session 每次 status 都要把排着的提交重放一遍，记住算过的
    const key = `${mine}|${base}|${theirs}|${lm}|${lt}|${union}`;
    const memo = (this._merges ||= new Map());
    if (memo.has(key)) return { ...memo.get(key) };
    const r = this.git.mergeBlobs(mine, base ?? EMPTY_BLOB, theirs, [lm, 'base', lt], union);
    const blob = this.git.hashBuffer(r.content);
    const res = r.conflicts === 0 ? { blob, kind: 'merged' } : { blob, kind: 'conflict', reason: 'content', conflicts: r.conflicts, lines: conflictRanges(r.content) };
    if (memo.size > 5000) memo.clear();
    memo.set(key, res);
    return { ...res };
  }

  // 一把很短的提交锁。几个 session 同时提交时排队进主线，免得有人一直抢不到。
  // 只在「读主线、合并、写提交」这几百毫秒里持有，Agent 思考的时候不占着。
  // 就算锁失效了也不会丢改动，因为移动主线指针仍然是比较并交换。
  withLock(fn) {
    if (this._locked) return fn();
    const lock = path.join(this.dir, 'land.lock');
    const deadline = Date.now() + 60000;
    for (;;) {
      try {
        const fd = fs.openSync(lock, 'wx');
        fs.writeSync(fd, String(process.pid));
        fs.closeSync(fd);
        break;
      } catch (e) {
        if (!['EEXIST', 'EPERM', 'EBUSY', 'EACCES'].includes(e.code)) throw e;
        // 持锁的进程如果中途死了，锁文件会留下来，放久了就当它作废
        try { if (Date.now() - fs.statSync(lock).mtimeMs > 30000) fs.unlinkSync(lock); } catch { /* 刚好被别人删了 */ }
        if (Date.now() > deadline) throw new MgError('别的提交一直没有结束，等得太久了，请稍后再试');
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10 + Math.random() * 30);
      }
    }
    this._locked = true;
    try {
      return fn();
    } finally {
      this._locked = false;
      try { fs.unlinkSync(lock); } catch { /* 已经不在了 */ }
    }
  }

  land(args) {
    return this.withLock(() => this.landLocked(args));
  }

  // 把一组文件版本合进主线，成为一个新提交。任何一个文件冲突，整组都不进。
  // items: [{ path, mine, base, force?, landedFor?: { ws, blob, base }, ...调用方自带的字段 }]
  landLocked({ items, author, committer, message, labels = {}, allowEmpty = false, trailers: extra = [] }) {
    for (const it of items) checkPath(it.path);
    for (let attempt = 0; attempt < 8; attempt++) {
      const T = this.tip();
      const tree = T && items.length ? this.git.lsTree(T, items.map((i) => i.path)) : new Map();
      const results = items.map((it) => {
        const cur = tree.get(it.path);
        const theirs = cur ? cur.blob : null;
        const r = it.force
          ? { blob: it.mine, kind: it.mine === theirs ? 'same' : 'direct' }
          : this.merge3(it.mine, it.base, theirs, { ...labels, union: this.isUnion(it.path) });
        return { ...it, theirs, mode: cur ? cur.mode : undefined, ...r };
      });
      if (results.some((r) => r.kind === 'conflict')) return { ok: false, tip: T, results };
      const changes = results.filter((r) => r.blob !== r.theirs).map((r) => ({ path: r.path, blob: r.blob, mode: r.mode }));
      if (!changes.length && !allowEmpty) return { ok: true, noop: true, tip: T, commit: T, version: this.version(T), results };
      const n = this.version(T) + 1;
      const trailers = [`Mg-Version: ${n}`, `Mg-Workspace: ${author}`];
      for (const it of items) {
        // 第四栏记下合并时用的起点，以后这个 session 的新提交要在它之上接着算
        for (const f of [it.landedFor, ...(it.alsoLanded || [])]) {
          if (f) trailers.push(`Mg-Landed: ${landedKey(f.ws, it.path, f.blob)}\t${f.base || '-'}\t${f.commit || '-'}`);
        }
      }
      trailers.push(...extra);
      const body = `${safeMessage(message)}\n\n${trailers.join('\n')}\n`;
      const treeHash = this.git.buildTree(T, changes);
      const commit = this.git.commitTree(treeHash, T ? [T] : [], body, author, committer || author);
      if (this._beforeCas) this._beforeCas(attempt);
      if (this.git.casRef(MAIN, commit, T)) {
        this.git.setRef(`refs/mg/v/${n}`, commit);
        if (n % 50 === 0) this.gc({ background: true }); // git 自己判断要不要整理，不要时几乎不花时间
        return { ok: true, noop: !changes.length, tip: T, commit, version: n, results };
      }
    }
    throw new MgError('主线一直在变，重试多次仍没能提交，请稍后再试');
  }

  // 主线历史里的两种记录：
  //   landed(…)  某个 session 排着的某个文件版本已经合进主线了吗，合并时用的起点 blob 是什么
  //   dropped(…) 主 session 看过、决定不要了吗
  // 记录按「session、路径、内容、它所在的那次排队提交」认。只按内容认的话，同一个 session 把同样的内容
  // 再交一次（合进去以后主线又改回去了，或者上次被放弃了）会被当成早就处理过，悄悄吞掉。
  // 0.1 的记录没有提交号，只能按内容认；不知道提交号的调用也按内容认
  history(T = this.tip()) {
    const tables = { L4: new Map(), L3: new Map(), oldL: new Map(), D4: new Map(), D3: new Map(), oldD: new Map() };
    if (T) {
      // 只取带记录行的提交。真实项目里主线有上千个提交，大多是只改笔记的
      const text = this.git.text(['log', '--format=%B', '-E', '--grep=^Mg-(Landed|Dropped): ', T]);
      // 提交记录是新的在前，同一个版本如果出现多次，保留最早那一次
      const put = (m4, m3, old, k, commit, v) => {
        m3.set(k, v);
        if (commit && commit !== '-') m4.set(`${k}\t${commit}`, v); else old.set(k, v);
      };
      for (const l of text.split('\n')) {
        if (l.startsWith('Mg-Landed: ')) {
          const [ws, p, blob, base, commit] = l.slice(11).replace(/\r$/, '').split('\t');
          put(tables.L4, tables.L3, tables.oldL, landedKey(ws, p, blob), commit, base && base !== '-' ? base : null);
        } else if (l.startsWith('Mg-Dropped: ')) {
          const [ws, p, blob, commit] = l.slice(12).replace(/\r$/, '').split('\t');
          put(tables.D4, tables.D3, tables.oldD, landedKey(ws, p, blob), commit, true);
        }
      }
    }
    const find = (m4, m3, old, ws, p, blob, commit) => {
      const k = landedKey(ws, p, blob);
      if (!commit) return m3.has(k) ? { hit: true, value: m3.get(k) } : { hit: false };
      if (m4.has(`${k}\t${commit}`)) return { hit: true, value: m4.get(`${k}\t${commit}`) };
      return old.has(k) ? { hit: true, value: old.get(k) } : { hit: false };
    };
    return {
      landed: (ws, p, blob, commit) => find(tables.L4, tables.L3, tables.oldL, ws, p, blob, commit),
      dropped: (ws, p, blob, commit) => find(tables.D4, tables.D3, tables.oldD, ws, p, blob, commit).hit,
    };
  }

  // 排在文件上、还没进主线的提交，按提交时间从早到晚。写了 ws 就只看这个 session 的
  pendingList({ ws: only } = {}) {
    const T = this.tip();
    const h = this.history(T);
    const mainTree = T ? this.git.lsTree(T) : new Map();
    const out = [];
    const refs = this.git.refs('refs/mg/ws/').filter(([ref]) => !only || ref === `refs/mg/ws/${only}`);
    // 所有 session 的提交一次取完，再顺着 parent 分到各条历史上。Windows 上起一个 git 进程要几十毫秒，
    // 真实仓库里有 39 个 session 排着提交
    let byHash = null;
    const historyOf = (tip) => {
      if (!byHash) byHash = new Map(this.git.logRaw(refs.map(([ref]) => ref)).map((e) => [e.hash, e]));
      const chain = [];
      for (let h = tip; h && byHash.has(h); h = byHash.get(h).parents[0]) chain.push(byHash.get(h));
      return chain;
    };
    for (const [ref, commit] of refs) {
      const ws = ref.slice('refs/mg/ws/'.length);
      const hist = historyOf(commit); // 这个 session 的全部提交，新的在前
      // 它最新的目录树：每次提交都是在上一次的目录树上替换几个文件，所以每个路径最后一次的改动就是现在的内容
      const tree = new Map();
      for (const e of hist) for (const [p, b] of e.changes) if (!tree.has(p)) tree.set(p, b);
      for (const [p, blob] of tree) {
        if (blob === null) continue;
        const m = this.unitOfPath(p);
        if (!m) continue;
        // 这个 session 对这个文件的历次提交，新的在前。按提交说明里的 Mg-Base 认：
        // 把同样的内容再交一次时目录树没变，git 看不出这次提交碰过它
        for (const e of hist) e.meta ||= parseBody(e.body);
        const chain = hist.filter((e) => e.changes.has(p) || e.meta.bases.has(p));
        if (!chain.length) continue;
        const blobOf = new Map(); // 每次提交时这个文件的内容
        let at = null;
        for (const e of [...chain].reverse()) { if (e.changes.has(p)) at = e.changes.get(p); blobOf.set(e.hash, at); }
        const c0 = chain[0].hash;
        if (h.landed(ws, p, blob, c0).hit || h.dropped(ws, p, blob, c0)) continue;
        const cur = mainTree.get(p);
        if (cur && cur.blob === blob) continue;
        const meta = chain[0].meta;
        const base = meta.bases.get(p) || { commit: null, blob: null };
        // 这个 session 更早的某个版本如果已经合进了主线，现在这个版本是在它之上改出来的，
        // 合并的起点就得包含那一次的改动。子 session 提交时未必知道那次已经合了（两边可能同时在动），
        // 所以由合并的一方自己重算：把那个已合并的版本重放到这次提交所基于的版本上。
        // 只看这次提交确实叠在上面的那几次：它在那之后同步过主线的话，起点里已经有了，不用再重放
        let candidates = chain.slice(1); // 0.1 的记录不知道叠没叠，照旧看全部
        if (base.stacked === null) candidates = [];
        else if (base.stacked && base.stacked !== '?') {
          const byHash = new Map(chain.map((e) => [e.hash, e]));
          candidates = [];
          for (let s = base.stacked; s && byHash.has(s);) {
            const e = byHash.get(s);
            candidates.push(e);
            const b = e.meta.bases.get(p);
            s = b && b.stacked && b.stacked !== '?' ? b.stacked : null;
          }
        }
        let baseBlob = base.blob;
        for (const e of candidates) {
          const old = blobOf.get(e.hash);
          if (!old) continue;
          const L = h.landed(ws, p, old, e.hash);
          if (!L.hit) continue;
          const r = this.merge3(old, L.value, baseBlob);
          if (r.kind !== 'conflict') baseBlob = r.blob;
          break;
        }
        // 从别的 session 拿来的内容：拿来之后可能又提交过几次，每一次的记录都要算上
        const takes = new Map();
        for (const e of chain) {
          for (const t of e.meta.takes.get(p) || []) {
            if (!h.landed(t.ws, p, t.blob, t.commit).hit) takes.set(`${t.ws}\t${t.blob}\t${t.commit}`, t);
          }
        }
        out.push({
          ws, path: p, rel: m.rel, unit: m.u.name, blob, baseBlob, baseCommit: base.commit, subject: meta.subject, time: chain[0].time, commit: c0,
          takes: [...takes.values()],
        });
      }
    }
    return out.sort((a, b) => a.time - b.time);
  }

  // 主线上最近一次改动某个路径的提交
  lastChange(p, commit) {
    const e = commit ? this.git.logEntries(commit, { path: p, limit: 1 })[0] : null;
    if (!e) return null;
    const meta = parseBody(e.body);
    return { version: meta.version, author: meta.workspace || e.author, subject: meta.subject };
  }

  // ----- 工作副本 -----

  wsFile(name) {
    return path.join(this.dir, 'ws', `${name}.json`);
  }

  // 工作副本目录的绝对路径。状态文件里记的是相对项目根的路径，项目整个搬走以后照样能用。
  // 旧版本记的是绝对路径，项目外的绝对路径按「单元的 workdir/名字」在项目里重新找：
  // 项目搬过家时它指向不存在的地方（实际用过的仓库全都搬过）；项目被复制过时它指向原项目，
  // 照着用就会去读写原项目里的工作副本
  wsDirOf(st) {
    const d = st.dir || '';
    if (!path.isAbsolute(d)) return path.resolve(this.root, d);
    const abs = path.resolve(d);
    if (relInside(this.root, abs) !== null) return abs;
    const u = this.config.units[st.unit];
    const here = path.resolve(this.root, (u && u.workdir) || 'work', st.name);
    // 只有 workdir 本来就设在项目外面时，才去项目外找
    if (relInside(this.root, here) !== null) return here;
    return fs.existsSync(abs) ? abs : here;
  }

  // 项目里某个目录下的共用文件：磁盘上有的，加上主线上有、磁盘上已经删掉的
  sharedUnder(prefix) {
    const inside = (k) => !prefix || k === prefix || k.startsWith(`${prefix}/`);
    const out = new Set([...this.scanShared().keys()].filter(inside));
    const T = this.tip();
    if (T) for (const p of this.git.lsTree(T, prefix ? [prefix] : undefined).keys()) if (this.isShared(p) && inside(p)) out.add(p);
    return [...out].sort();
  }

  // 状态文件里记的目录：在项目里就记相对路径
  dirForState(abs) {
    const rel = relInside(this.root, abs);
    return rel === null ? abs : rel;
  }

  workspaceNames() {
    return listDir(path.join(this.dir, 'ws')).map((e) => e.name).filter((f) => f.endsWith('.json')).map((f) => f.slice(0, -5)).sort();
  }

  loadWorkspace(name) {
    const f = this.wsFile(name);
    let st;
    try { st = readJson(f); } catch { st = null; }
    if (!st || !st.name) {
      if (this.abandoned(name)) throw new MgError(`工作副本 ${name} 建到一半被打断了（状态文件是空的）。用同样的名字再 status 一次会重新建；不要了就运行 mg drop ${name}`);
      if (fs.existsSync(f)) throw new MgError(`工作副本 ${name} 正在被另一个进程新建，稍后再试`);
      const names = this.workspaceNames();
      const some = names.length > 10 ? `${names.slice(0, 10).join('、')} 等 ${names.length} 个` : names.join('、') || '无';
      throw new MgError(`没有名为 ${name} 的工作副本。已有：${some}`);
    }
    return new Workspace(this, st);
  }

  // 新建工作副本时先占一个空的状态文件，铺完文件再写内容。进程在中间被杀掉，空文件就留下了：
  // 一分钟以前的空文件当作被丢下的，可以重新建
  abandoned(name) {
    const f = this.wsFile(name);
    let stat;
    try { stat = fs.statSync(f); } catch { return false; }
    if (Date.now() - stat.mtimeMs < 60000) return false;
    try { const st = readJson(f); return !st || !st.name; } catch { return true; }
  }

  findWorkspaceByDir(cwd) {
    const c = path.resolve(cwd);
    for (const n of this.workspaceNames()) {
      let st;
      try { st = readJson(this.wsFile(n)); } catch { continue; }
      if (st && st.dir && relInside(this.wsDirOf(st), c) !== null) return new Workspace(this, st);
    }
    return null;
  }

  // 一个工作副本的概况，给 mg list 和 mg drop 用。只读，不改任何状态
  inspect(name, h = this.config.lead ? this.history() : NO_HISTORY) {
    const ws = this.loadWorkspace(name);
    const st = ws.state;
    const tip = this.git.tip(`refs/mg/ws/${name}`);
    const info = {
      name, role: st.role, dir: ws.dir, relDir: relInside(this.root, ws.dir), missing: !fs.existsSync(ws.dir),
      modified: [], untracked: [], queued: [], created: st.created || null,
      lastCommit: tip ? Number(this.git.text(['log', '-1', '--format=%ct', tip])) * 1000 : null,
    };
    if (info.missing) return info;
    const scan = ws.scan();
    ws.settle(h);
    for (const rel of ws.changed(scan)) (ws.tracked(rel) ? info.modified : info.untracked).push(rel);
    info.queued = Object.keys(st.committed);
    info.files = [...scan.keys()];
    return info;
  }

  // 删掉一个工作副本：状态文件和目录都删，排着的提交从待合并里消失，历史留在 refs/mg/archive/ 下。
  // 默认只删「删了不丢东西」的：没有未提交的改动、没有新文件、没有排着的提交，也不是主 session 的
  dropWorkspace(name, { force = false, keepDir = false } = {}) {
    let info;
    try { info = this.inspect(name); } catch (e) {
      // 建到一半被打断的：只有一个空的状态文件，删掉它就行
      if (!(e instanceof MgError) || !this.abandoned(name)) throw e;
      fs.unlinkSync(this.wsFile(name));
      return { name, role: null, archived: null, dirLeft: null, queued: 0 };
    }
    if (!force) {
      if (info.role === 'main') throw new MgError(`${name} 是主 session 的工作副本。确实要删就加 --force`);
      const left = [];
      if (info.modified.length) left.push(`${info.modified.length} 个文件改了没提交（${info.modified.slice(0, 3).join('、')}${info.modified.length > 3 ? ' …' : ''}）`);
      if (info.untracked.length) left.push(`${info.untracked.length} 个新文件没提交（${info.untracked.slice(0, 3).join('、')}${info.untracked.length > 3 ? ' …' : ''}）`);
      if (info.queued.length) left.push(`${info.queued.length} 个文件的提交还排着等合并`);
      if (left.length) throw new MgError(`${name} 还有${left.join('，')}。确实不要了就加 --force`);
    }
    const ref = `refs/mg/ws/${name}`;
    const tip = this.git.tip(ref);
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*$/, '');
    let archived = null;
    if (tip) {
      archived = `refs/mg/archive/${name}/${stamp}`;
      this.git.setRef(archived, tip);
      this.git.raw(['update-ref', '-d', ref, tip]);
    }
    // 存档也挪到 archive 下，免得以后同名的新工作副本读到它
    for (const [sref, c] of this.git.refs(`refs/mg/save/${name}/`)) {
      this.git.setRef(`refs/mg/archive/${name}/${stamp}-save/${sref.slice(`refs/mg/save/${name}/`.length)}`, c);
      this.git.raw(['update-ref', '-d', sref, c]);
    }
    fs.unlinkSync(this.wsFile(name));
    let dirLeft = null;
    // 只删项目里面的目录，免得状态文件里的路径写坏了时删到别处。
    // 不加 --force 时只删归 multigit 管的文件：目录里常有编译产物、测试结果，它们不在规则里，不能当成「闲着」一起删
    if (!keepDir && !info.missing && info.relDir) {
      try {
        if (force) fs.rmSync(info.dir, { recursive: true, force: true });
        else {
          for (const rel of info.files) fs.rmSync(path.join(info.dir, rel), { force: true });
          const others = removeEmptyDirs(info.dir);
          if (others) dirLeft = `${info.dir}（里面还有 ${others} 个不归 multigit 管的文件，没删；不要了就加 --force）`;
        }
      } catch (e) { dirLeft = `${info.dir}（${e.code || e.message}）`; }
    } else if (!info.missing) dirLeft = info.dir;
    return { name, role: info.role, archived, dirLeft, queued: info.queued.length };
  }

  // 把松散对象打包。multigit 只用底层命令，git 平时的自动整理不会发生：
  // 真实仓库用了三周，一个对象都没打包过，最大的一个有 8500 个松散对象、283 MB
  gc({ background = false } = {}) {
    if (background) {
      const p = spawn('git', ['--git-dir', this.git.gitDir, 'gc', '--auto', '--quiet'], { detached: true, stdio: 'ignore', windowsHide: true });
      p.on('error', () => { /* 没起来就算了，下次再说 */ });
      p.unref();
      return null;
    }
    const before = this.git.text(['count-objects', '-v']);
    this.git.raw(['gc', '--quiet']);
    const after = this.git.text(['count-objects', '-v']);
    const kb = (t) => { const g = (k) => Number((new RegExp(`^${k}: (\\d+)$`, 'm').exec(t) || [])[1] || 0); return g('size') + g('size-pack'); };
    return { beforeKB: kb(before), afterKB: kb(after) };
  }

  // 打开已有的工作副本，或者新建一个并把主线当前的文件铺进去
  openWorkspace({ name, role, unit, cwd } = {}) {
    this.reload();
    if (name && !/^[A-Za-z0-9_-]+$/.test(name)) throw new MgError('工作副本的名字只能用字母、数字、下划线和短横线');
    if (!name && role === 'main') name = 'main';
    let reclaim = false; // 接着建一个建到一半被打断的
    if (name && fs.existsSync(this.wsFile(name))) {
      if (!this.abandoned(name)) return { ws: this.loadWorkspace(name), created: false };
      fs.unlinkSync(this.wsFile(name));
      reclaim = true;
    }

    const uname = unit || this.guessUnit(cwd);
    const u = this.unit(uname);
    const r = role === 'main' ? 'main' : 'worker';
    const dirOf = (x) => path.join(this.root, u.workdir, x);
    const busy = (x) => fs.existsSync(dirOf(x)) && fs.readdirSync(dirOf(x)).length > 0;
    let n = name;
    if (n) {
      fs.closeSync(fs.openSync(this.wsFile(n), 'wx'));
      if (!reclaim && busy(n)) {
        fs.unlinkSync(this.wsFile(n));
        throw new MgError(`目录 ${dirOf(n)} 已经存在而且不是空的，没法在这里新建工作副本`);
      }
    } else {
      // 自动取名时跳过目录被占着的名字（删工作副本时留下的目录），不然以后每次新建都撞在同一个名字上
      for (let i = 1; ; i++) {
        n = `s${i}`;
        if (this.abandoned(n)) { try { fs.unlinkSync(this.wsFile(n)); } catch { /* 别人先清掉了 */ } }
        try { fs.closeSync(fs.openSync(this.wsFile(n), 'wx')); } catch (e) { if (e.code !== 'EEXIST') throw e; continue; }
        if (!busy(n)) break;
        fs.unlinkSync(this.wsFile(n));
      }
    }
    const dir = dirOf(n);
    fs.mkdirSync(dir, { recursive: true });
    const T = this.tip();
    const base = {};
    for (const [rel, blob] of this.unitTree(u, T)) {
      const f = path.join(dir, rel);
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, this.blob(blob));
      base[rel] = { commit: T, blob };
    }
    const state = { name: n, unit: uname, role: r, dir: this.dirForState(dir), created: new Date().toISOString(), base, committed: {}, mine: {}, resolving: {} };
    writeJsonAtomic(this.wsFile(n), state);
    if (r === 'main' && !this.config.lead) { this.config.lead = true; this.saveConfig(); }
    return { ws: new Workspace(this, state), created: true };
  }
}

// ---------- 工作副本 ----------

export class Workspace {
  constructor(repo, state) {
    this.repo = repo;
    this.state = state;
    this.cwd = null; // 解析相对路径时额外参考的目录
    // 真实项目里有编排脚本自己写状态文件，把 base 写成了一个提交号：当成「所有文件都基于这个提交」
    if (typeof state.base === 'string') {
      const c = state.base;
      state.base = {};
      try {
        for (const [rel, blob] of repo.unitTree(repo.unit(state.unit), c)) state.base[rel] = { commit: c, blob };
      } catch { /* 提交不存在：当作什么都没拿到 */ }
    }
    for (const k of ['base', 'committed', 'mine', 'resolving', 'dropped']) {
      if (!state[k] || typeof state[k] !== 'object' || Array.isArray(state[k])) state[k] = {};
    }
    this._dir = repo.wsDirOf(state);
    state.dir = repo.dirForState(this._dir); // 旧版本记的绝对路径，下次保存时改成相对路径
  }

  get name() { return this.state.name; }
  get dir() { return this._dir; }
  get unit() { return this.repo.unit(this.state.unit); }
  get isMain() { return this.state.role === 'main'; }
  // 我的提交是不是先排着、等主 session 来合
  get queues() { return !!this.repo.config.lead && !this.isMain; }

  save() { writeJsonAtomic(this.repo.wsFile(this.name), this.state); }
  abs(rel) { return path.join(this._dir, rel); }
  scan() {
    // 目录整个不见了时，扫出来是空的，看上去就像所有文件都被删了。照这个提交会把主线上的文件全删掉，所以先拦住
    if (!fs.existsSync(this._dir)) {
      throw new MgError(`工作副本 ${this.name} 的目录不见了：${this._dir}。调用 status 会按记录重新铺一份；不再用它就运行 mg drop ${this.name}。`);
    }
    return this.repo.scanDir(this._dir, this.unit);
  }

  writeFile(rel, blob) {
    const f = this.abs(rel);
    if (blob === null) { try { fs.unlinkSync(f); } catch { /* 本来就没有 */ } return; }
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, this.repo.blob(blob));
  }

  // 把调用方给的路径认成工作副本里的文件，或者共用文件。绝对路径、相对工作副本、相对项目根都可以。
  resolve(file) {
    const repo = this.repo;
    const u = this.unit;
    const dir = this._dir;
    const cands = [];
    if (path.isAbsolute(file)) cands.push(path.resolve(file));
    else {
      cands.push(path.resolve(dir, file), path.resolve(repo.root, file));
      if (this.cwd) cands.push(path.resolve(this.cwd, file));
    }
    // 同一个相对路径可能既像工作副本里的文件，又像项目根下的共用文件。
    // 先认工作副本里确实有的（磁盘上存在，或者记录里有），再认共用文件。
    const st = this.state;
    let fallback = null;
    for (const c of cands) {
      const rel = relInside(dir, c);
      if (!rel || !u.match(rel)) continue;
      if (fs.existsSync(c) || st.base[rel] || st.committed[rel]) return { kind: 'ws', rel };
      fallback ||= { kind: 'ws', rel };
    }
    for (const c of cands) {
      const p = relInside(repo.root, c);
      if (p && repo.isShared(p)) return { kind: 'shared', path: p };
    }
    if (!path.isAbsolute(file)) {
      const m = repo.unitOfPath(toPosix(file));
      if (m && m.u.name === u.name) return { kind: 'ws', rel: m.rel };
    }
    // 工作副本里没有这个文件，项目别处却有一个同名的真实文件：说的是那一个，它没登记成共用文件
    const outside = cands.find((c) => relInside(dir, c) === null && fs.existsSync(c));
    if (fallback && !outside) return fallback;
    throw new MgError(`${file} 不在你的工作副本（${dir}）里，也不是登记过的共用文件`);
  }

  // files 参数里写的是一个目录时，认出它是工作副本里的目录还是项目里放共用文件的目录
  dirArg(file) {
    const cands = path.isAbsolute(file) ? [path.resolve(file)]
      : [path.resolve(this._dir, file), path.resolve(this.repo.root, file), ...(this.cwd ? [path.resolve(this.cwd, file)] : [])];
    for (const c of cands) {
      let st;
      try { st = fs.statSync(c); } catch { continue; }
      if (!st.isDirectory()) return null;
      const rel = relInside(this._dir, c);
      if (rel !== null) return { kind: 'ws', rel };
      const p = relInside(this.repo.root, c);
      if (p !== null && p !== '') return { kind: 'shared', path: p };
    }
    return null;
  }

  // 把 files 参数认成具体的文件。写目录时展开成它下面的全部文件，新文件也算，像 git add 一个目录。
  // lenient 时认不出的文件不报错，放进 invalid 里交给调用方：真实项目里一次提交 12 个文件，
  // 其中一个没登记成共用文件，整批都被拒了
  pick(files, scan, { lenient = false } = {}) {
    const st = this.state;
    const ws = new Set();
    const shared = new Set();
    const wsDirs = [];
    const invalid = [];
    const named = new Set(); // 直接写了名字的文件（不是从目录展开出来的）
    for (const f of files) {
      const d = this.dirArg(f);
      if (d && d.kind === 'ws') {
        const inside = (k) => !d.rel || k.startsWith(`${d.rel}/`);
        wsDirs.push(d.rel);
        for (const k of [...scan.keys(), ...Object.keys(st.base), ...Object.keys(st.committed)]) if (inside(k)) ws.add(k);
      } else if (d) {
        const under = this.repo.sharedUnder(d.path);
        if (!under.length && lenient) invalid.push(f);
        for (const p of under) shared.add(p);
      } else {
        let r;
        try { r = this.resolve(f); } catch (e) { if (lenient && e instanceof MgError) { invalid.push(f); continue; } throw e; }
        if (r.kind === 'shared') shared.add(r.path); else ws.add(r.rel);
        named.add(r.kind === 'shared' ? r.path : r.rel);
      }
    }
    // has：某个路径是不是被选中了。写目录时，目录下我这里还没有的文件（主线上新加的）也算
    const has = (rel) => ws.has(rel) || wsDirs.some((d) => !d || rel.startsWith(`${d}/`));
    return { ws: [...ws].sort(), shared: [...shared].sort(), has, invalid, named };
  }

  // 已经纳入版本的文件：我拿到的主线版本里有，或者我提交过。其余的是新文件
  tracked(rel) {
    const st = this.state;
    // 主线上已删、我这边保留着内容的冲突文件也算：报冲突时说了「再次 commit 会把它加回去」
    return !!(st.base[rel] || st.committed[rel] || st.mine[rel] !== undefined);
  }

  // 不写 files 的 commit 会不会带上这个文件。新文件也带上，Agent 不用记自己加过哪些文件；
  // 只扣下路径里有以点开头的一段的新文件：真实仓库主线里混进过的草稿全是这种
  // （测评脚本留下的 .last_green.asc、.last_green_hdrs/、.base/）。缓存本来就不进版本
  autoCommits(rel) {
    return this.tracked(rel) || !rel.split('/').some((seg) => seg.startsWith('.'));
  }

  // 判断「改没改」时拿来比较的版本：我排着的那次提交（按同步后的主线重放过的样子），
  // 没有排着的提交时，就是我拿到的主线版本
  reference(rel) {
    const c = this.state.committed[rel];
    if (c) return c.anchor ?? c.blob;
    const b = this.state.base[rel];
    return b ? b.blob : null;
  }

  changed(scan) {
    const st = this.state;
    const out = [];
    for (const rel of new Set([...scan.keys(), ...Object.keys(st.base), ...Object.keys(st.committed)])) {
      // 后来加进 ignore 或 exclude 的文件：扫描时不收了，不能因此当成被删掉（待合并里也不再列它们）
      if (!scan.has(rel) && !this.unit.match(rel)) continue;
      if ((scan.get(rel) ?? null) !== this.reference(rel)) out.push(rel);
    }
    return out.sort();
  }

  // 我排着的提交一旦被合进主线，它就成了我和主线共同的起点：之后判断改没改、同步、再次提交，
  // 都以它为准，而不是更早拿到的主线版本。
  //
  // 这里用的是 anchor 而不是提交时的原样内容。提交排着的期间我可能同步过主线，
  // anchor 是「这次提交重放到我已经同步到的主线上」的样子，它同时包含这次提交的改动
  // 和我已经拿到的别人的改动，这才是我的目录和主线真正的共同起点。
  //
  // 被合并的不一定是我最新的那次提交。主 session 动手合并的时候我可能又提交了新的，
  // 所以稍早的几次提交也留着（older），逐个核对。
  //
  // 主 session 也可能决定不要我的某次提交（merge 时写 drop）。被放弃的是我最新的那次时，
  // 它不再算排着，文件回到「已改未提交」，改动仍在我的目录里，status 会告诉我一次。
  settle(h) {
    const st = this.state;
    const u = this.unit;
    for (const [rel, c] of Object.entries(st.committed)) {
      const p = this.repo.mainPath(u, rel);
      const landed = (v) => h.landed(this.name, p, v.blob, v.commit).hit;
      const dropped = (v) => h.dropped(this.name, p, v.blob, v.commit);
      const chain = [c, ...(c.older || [])]; // 新的在前
      const i = chain.findIndex(landed);
      if (i === 0) {
        st.base[rel] = { commit: null, blob: c.anchor ?? c.blob };
        delete st.committed[rel];
        continue;
      }
      if (i > 0) {
        st.base[rel] = { commit: null, blob: chain[i].anchor ?? chain[i].blob };
        c.older = chain.slice(1, i); // 比被合并的那次更新的还留着
      }
      if (dropped(c)) {
        st.dropped[rel] = c.message;
        delete st.committed[rel];
      } else if (c.older && c.older.length) {
        c.older = c.older.filter((v) => !dropped(v));
      }
    }
  }

  // 目录被删掉了（编排脚本清理过，或者手工删了）：按记录重新铺一份，我排着的提交也铺回去
  rebuildIfMissing() {
    if (fs.existsSync(this._dir)) return false;
    fs.mkdirSync(this._dir, { recursive: true });
    for (const rel of new Set([...Object.keys(this.state.base), ...Object.keys(this.state.committed)])) {
      const b = this.reference(rel);
      if (b) this.writeFile(rel, b);
    }
    return true;
  }

  hasMarkers(rel, scan) {
    const b = scan.get(rel);
    return !!b && CONFLICT_MARK.test(this.repo.blob(b).toString('latin1'));
  }

  // 记下冲突前我的内容，restore(文件, "mine") 取回的就是它。
  // 文件里还留着上一次的冲突标记时（没解决就又 sync 了一次），原文是上次记下的那份，不能拿带标记的内容盖掉它。
  // 先存状态再写冲突文件：中途被打断时，原文已经记下了
  rememberMine(rel, blob) {
    const st = this.state;
    const marked = blob && CONFLICT_MARK.test(this.repo.blob(blob).toString('latin1'));
    if (st.mine[rel] !== undefined && marked) return;
    st.mine[rel] = blob;
    this.save();
  }

  // 把一次三方合并的结果落到工作副本里，并把「我基于的版本」前移到主线当时的版本
  apply(rel, r, tipCommit) {
    const st = this.state;
    let what = 'none';
    if (r.kind === 'theirs') { this.writeFile(rel, r.theirs); what = 'updated'; }
    else if (r.kind === 'merged') { this.writeFile(rel, r.blob); what = 'merged'; }
    else if (r.kind === 'conflict') {
      what = 'conflict';
      if (r.reason === 'content') { this.rememberMine(rel, r.mine); this.writeFile(rel, r.blob); }
      else if (r.reason === 'deleted-here') this.writeFile(rel, r.theirs);
      else st.mine[rel] = r.mine; // 二进制文件，或者主线上已删除：保留我的内容
    }
    if (r.theirs === null) delete st.base[rel];
    else st.base[rel] = { commit: tipCommit, blob: r.theirs };
    return what;
  }

  // ----- status -----

  status() {
    const repo = this.repo;
    repo.reload();
    const u = this.unit;
    const st = this.state;
    const T = repo.tip();
    const tree = repo.unitTree(u, T);
    const rebuilt = this.rebuildIfMissing();
    const scan = this.scan();
    const h = repo.config.lead ? repo.history(T) : NO_HISTORY;
    this.settle(h);

    const behind = [];
    for (const rel of new Set([...tree.keys(), ...Object.keys(st.base)])) {
      const theirs = tree.get(rel) ?? null;
      const b = st.base[rel] ? st.base[rel].blob : null;
      if (theirs === b) continue;
      const cur = scan.get(rel) ?? null;
      if (cur === theirs) {
        // 内容已经和主线一样，只是记录落后了，悄悄补上
        if (theirs === null) delete st.base[rel]; else st.base[rel] = { commit: T, blob: theirs };
        delete st.committed[rel];
        continue;
      }
      behind.push({ rel, needMerge: cur !== b, info: null, deleted: theirs === null });
    }
    // 谁改的、说明是什么：每个文件要单独查一次历史，只查会显示出来的那些
    behind.sort((x, y) => (x.rel < y.rel ? -1 : 1));
    for (const b of behind.slice(0, 20)) b.info = repo.lastChange(repo.mainPath(u, b.rel), T);

    const all = this.changed(scan);
    const modified = all.filter((rel) => this.tracked(rel));
    const added = all.filter((rel) => !this.tracked(rel) && this.autoCommits(rel));
    const untracked = all.filter((rel) => !this.autoCommits(rel));
    const conflicted = Object.keys(st.mine).filter((rel) => this.hasMarkers(rel, scan));
    const queued = Object.entries(st.committed)
      .filter(([rel, c]) => u.match(rel) && !h.landed(this.name, repo.mainPath(u, rel), c.blob, c.commit).hit && (tree.get(rel) ?? null) !== c.blob)
      .map(([rel, c]) => ({ rel, message: c.message }));
    const dropped = Object.entries(st.dropped).map(([rel, message]) => ({ rel, message }));
    st.dropped = {}; // 只报一次
    const pending = this.isMain ? repo.pendingList().filter((p) => p.unit === u.name) : [];
    // 从别的 session 拿来、还没提交的文件。带冲突标记的是正在手工合并的
    const taking = Object.entries(st.resolving).map(([rel, v]) => ({ rel, ws: [...(v.also || []).map((x) => x.ws), v.ws].join('+'), markers: this.hasMarkers(rel, scan) }));

    const sharedChanged = [];
    if ((repo.config.shared || []).length) {
      const mainTree = T ? repo.git.lsTree(T) : new Map();
      for (const [p, blob] of repo.scanShared()) {
        const cur = mainTree.get(p);
        if (!cur || cur.blob !== blob) sharedChanged.push(p);
      }
    }
    this.save();
    return {
      name: this.name, dir: this.dir, relDir: relInside(repo.root, this.dir), role: st.role, lead: !!repo.config.lead, version: repo.version(T),
      modified, added, untracked, behind, conflicted, queued, dropped, pending, sharedChanged, taking, rebuilt, saves: this.saves(),
    };
  }

  // ----- commit -----

  // 存档：把工作副本里现在的全部文件存一份快照，只给自己用，不排队、不进主线。
  // 真实项目里子 session 为了「留住测过的那一版」，把研究稿当提交排进队列（说明里写着「研究勿合」），
  // 或者在目录里放 .last_green.asc 这类副本、从打包的作业里还原。存档代替这些做法：
  // 同一个名字可以存很多次，restore 和 diff 的版本写这个名字就是最近存的那份
  snapshot(label, message) {
    const repo = this.repo;
    // 版本的各种写法共用一个名字空间：存档名不能和 base、mine、main、v12、工作副本名撞上，否则恢复时会拿错版本
    if (!/^[A-Za-z][A-Za-z0-9_.-]{0,40}$/.test(label) || ['base', 'mine', 'main'].includes(label) || /^v\d+$/.test(label)) {
      throw new MgError(`存档的名字要以字母开头，只用字母、数字、点、下划线和短横线，不能叫 base、mine、main 或 v 加数字：${label}`);
    }
    if (repo.workspaceNames().includes(label)) throw new MgError(`${label} 是一个工作副本的名字，存档换个名字，比如 green`);
    const scan = this.scan();
    const ref = `refs/mg/save/${this.name}/${label}`;
    const prev = repo.git.tip(ref);
    const tree = repo.git.buildTree(null, [...scan].map(([rel, blob]) => ({ path: checkPath(rel), blob })));
    const body = `${safeMessage(message && message.trim() ? message : `存档 ${label}`)}\n\nMg-Workspace: ${this.name}\n`;
    const commit = repo.git.commitTree(tree, prev ? [prev] : [], body, this.name);
    repo.git.setRef(ref, commit);
    return { kind: 'saved', label, files: scan.size, times: repo.git.revCount(commit) };
  }

  // 我的存档名
  saves() {
    return this.repo.git.refs(`refs/mg/save/${this.name}/`).map(([ref]) => ref.slice(`refs/mg/save/${this.name}/`.length));
  }

  // 存档名指的提交：自己的写名字，别人的写「session/名字」
  saveCommit(spec) {
    const m = /^(?:([A-Za-z0-9_-]+)\/)?([A-Za-z][A-Za-z0-9_.-]*)$/.exec(spec);
    if (!m) return null;
    return this.repo.git.tip(`refs/mg/save/${m[1] || this.name}/${m[2]}`);
  }

  commit({ message, files, save } = {}) {
    const repo = this.repo;
    repo.reload();
    if (save) return this.snapshot(save, message);
    if (!message || !message.trim()) throw new MgError('commit 需要一句说明：改了什么、为什么');
    const u = this.unit;
    const st = this.state;
    if (repo.config.lead) this.settle(repo.history());
    const scan = this.scan();
    const changedAll = this.changed(scan);

    // 不写 files 时提交全部改动，新文件也算；以点开头的新文件只报出来
    let rels = changedAll.filter((rel) => this.autoCommits(rel));
    const untracked = files && files.length ? [] : changedAll.filter((rel) => !this.autoCommits(rel));
    let sharedPaths = [];
    const notChanged = [];
    let invalid = [];
    // 写了名字却没改动的文件要报出来（常常是改了别处的同名文件）；写目录时目录里没改的不算
    let named = new Set();
    if (files && files.length) {
      const picked = this.pick(files, scan, { lenient: true });
      rels = picked.ws.filter((rel) => changedAll.includes(rel));
      named = picked.named;
      notChanged.push(...picked.ws.filter((rel) => !changedAll.includes(rel) && named.has(rel)));
      sharedPaths = picked.shared;
      invalid = picked.invalid;
    }
    const unresolved = rels.filter((rel) => st.mine[rel] !== undefined && this.hasMarkers(rel, scan));
    if (unresolved.length) return { kind: 'unresolved', files: unresolved };
    // 没写 files 时顺带提交了哪些新文件：报出来，混进了草稿一眼能看到
    const added = files && files.length ? [] : rels.filter((rel) => !this.tracked(rel));
    const extra = { untracked, added, invalid, notChanged }; // notChanged 下面还会往里加共用文件

    const T0 = repo.tip();
    const mainShared = T0 && sharedPaths.length ? repo.git.lsTree(T0, sharedPaths) : new Map();
    const sharedItems = [];
    for (const p of sharedPaths) {
      const f = path.join(repo.root, p);
      const mine = fs.existsSync(f) ? repo.git.hashFiles([f])[0] : null;
      const cur = mainShared.get(p);
      if (mine === (cur ? cur.blob : null)) { if (named.has(p)) notChanged.push(p); continue; }
      sharedItems.push({ path: p, mine, force: true, shared: true });
    }
    if (!rels.length && !sharedItems.length) return { kind: 'nothing', notChanged, ...extra };

    // 有主 session 时，子 session 的提交先排在文件上
    if (this.queues) {
      const out = { kind: 'queued', files: [], skippedDeletes: [], shared: null, id: null, ...extra };
      const changes = [];
      const lines = [];
      for (const rel of rels) {
        const mine = scan.get(rel) ?? null;
        if (mine === null) { out.skippedDeletes.push(rel); continue; }
        const b = st.base[rel];
        const prev = st.committed[rel];
        const older = prev ? [{ blob: prev.blob, anchor: prev.anchor ?? null, commit: prev.commit ?? null }, ...(prev.older || [])].slice(0, 16) : [];
        st.committed[rel] = { blob: mine, anchor: mine, baseCommit: b ? b.commit : null, baseBlob: b ? b.blob : null, message: message.trim(), time: Date.now(), older };
        delete st.mine[rel];
        const p = checkPath(repo.mainPath(u, rel));
        changes.push({ path: p, blob: mine });
        lines.push(`Mg-Base: ${p}\t${b ? b.commit : '-'}\t${b ? b.blob : '-'}\t${prev ? prev.commit || '?' : '-'}`);
        // 这个文件里有从别的 session 拿来（sync from）的内容：主 session 合我的时候，把那个 session 的也记成合过了
        const t = st.resolving[rel];
        if (t) {
          for (const x of [t, ...(t.also || [])]) lines.push(`Mg-Takes: ${landedKey(x.ws, p, x.blob)}\t${x.base || '-'}\t${x.commit || '-'}`);
          delete st.resolving[rel];
        }
        out.files.push(rel);
      }
      if (changes.length) {
        const ref = `refs/mg/ws/${this.name}`;
        const prev = repo.git.tip(ref);
        const tree = repo.git.buildTree(prev, changes);
        const body = `${safeMessage(message)}\n\nMg-Workspace: ${this.name}\n${lines.join('\n')}\n`;
        const commit = repo.git.commitTree(tree, prev ? [prev] : [], body, this.name);
        // 指针没被别人动过却没移成，是 git 正在整理引用时锁着，等一下再试
        let ok = repo.git.casRef(ref, commit, prev);
        for (let i = 0; !ok && i < 20 && repo.git.tip(ref) === prev; i++) { nap(25); ok = repo.git.casRef(ref, commit, prev); }
        if (!ok) throw new MgError(`工作副本 ${this.name} 正被另一个进程同时提交。一个工作副本只能给一个 session 用：子代理要在每次调用里写自己的 workspace`);
        // 记下每个文件这次排在哪个提交上：主线的合并、放弃记录按提交认
        for (const rel of out.files) st.committed[rel].commit = commit;
        // 排着的提交没有主线版本号，给它一个能在 diff、restore 里引用的名字：s3#4 是 s3 的第 4 次提交
        out.id = `${this.name}#${repo.git.revCount(commit)}`;
      }
      if (sharedItems.length) {
        const res = repo.land({ items: sharedItems, author: this.name, message });
        out.shared = { version: res.version, noop: !!res.noop, files: sharedItems.map((i) => i.path) };
      }
      this.save();
      if (!out.files.length && !out.shared) return { kind: 'nothing', notChanged, skippedDeletes: out.skippedDeletes, ...extra };
      return out;
    }

    // 没有主 session，或者我就是主 session：直接合进主线
    const items = rels.map((rel) => {
      const it = { rel, path: repo.mainPath(u, rel), mine: scan.get(rel) ?? null, base: st.base[rel] ? st.base[rel].blob : null };
      const t = st.resolving[rel];
      if (t) { it.landedFor = t; it.alsoLanded = t.also; }
      return it;
    });
    const res = repo.land({ items: [...items, ...sharedItems], author: this.name, message, labels: { mine: this.name, theirs: 'main' } });

    if (res.ok) {
      const out = { kind: 'landed', version: res.version, noop: !!res.noop, files: [], behind: 0, ...extra };
      for (const r of res.results) {
        if (r.shared) { out.files.push({ file: r.path, how: 'shared' }); continue; }
        if (r.blob !== r.mine) this.writeFile(r.rel, r.blob);
        if (r.blob === null) delete st.base[r.rel];
        else st.base[r.rel] = { commit: res.commit, blob: r.blob };
        delete st.mine[r.rel];
        delete st.resolving[r.rel];
        delete st.committed[r.rel];
        out.files.push({ file: r.rel, how: r.kind, with: r.kind === 'merged' ? repo.lastChange(r.path, res.tip) : null, deleted: r.blob === null });
      }
      const tree = repo.unitTree(u, res.commit);
      for (const rel of new Set([...tree.keys(), ...Object.keys(st.base)])) {
        if ((tree.get(rel) ?? null) !== (st.base[rel] ? st.base[rel].blob : null)) out.behind++;
      }
      this.save();
      return out;
    }

    // 有冲突：整组不进主线。把能合的先合好、合不了的留下冲突标记，都写回工作副本。
    const out = { kind: 'conflict', version: repo.version(res.tip), files: [], merged: [], ...extra };
    for (const r of res.results) {
      if (r.shared) continue;
      const what = this.apply(r.rel, r, res.tip);
      if (what === 'conflict') out.files.push({ file: r.rel, reason: r.reason, conflicts: r.conflicts, lines: r.lines || [], with: repo.lastChange(r.path, res.tip) });
      else if (what === 'merged') out.merged.push(r.rel);
    }
    this.save();
    return out;
  }

  // ----- sync -----

  sync({ files, from, hunks } = {}) {
    const repo = this.repo;
    repo.reload();
    if (hunks && hunks.length && !from) throw new MgError('挑块只能用在拿别的 session 的改动上：写 from');
    if (from) return this.syncFrom({ files, from, hunks });
    const u = this.unit;
    const st = this.state;
    const T = repo.tip();
    const tree = repo.unitTree(u, T);
    const scan = this.scan();
    // 「哪些已经合了」和「主线现在的内容」必须取自同一个时刻，否则别人恰好在这中间合并时会对不上
    if (repo.config.lead) this.settle(repo.history(T));

    let rels = [...new Set([...tree.keys(), ...Object.keys(st.base)])];
    if (files && files.length) {
      const picked = this.pick(files, scan);
      rels = [...new Set([...rels, ...picked.ws])].filter(picked.has);
    }

    const out = { version: repo.version(T), updated: [], merged: [], conflicts: [] };
    for (const rel of rels.sort()) {
      const theirs = tree.get(rel) ?? null;
      const b = st.base[rel] ? st.base[rel].blob : null;
      if (theirs === b) continue;
      const mine = scan.get(rel) ?? null;
      // 我还排着的提交，跟着这次同步一起重放到新的主线上
      const c = st.committed[rel];
      if (c) {
        for (const v of [c, ...(c.older || [])]) {
          const a = repo.merge3(v.anchor ?? v.blob, b, theirs);
          v.anchor = a.kind === 'conflict' ? null : a.blob;
        }
      }
      const r = { ...repo.merge3(mine, b, theirs, { mine: this.name, theirs: 'main' }), mine, theirs };
      const what = this.apply(rel, r, T);
      if (what === 'updated') out.updated.push(rel);
      else if (what === 'merged') out.merged.push(rel);
      else if (what === 'conflict') out.conflicts.push({ file: rel, reason: r.reason, conflicts: r.conflicts, lines: r.lines || [], with: repo.lastChange(repo.mainPath(u, rel), T) });
    }
    this.save();
    return out;
  }

  // 直接拿另一个 session 已经提交、但还没合进主线的版本。
  //
  // 三方合并的起点是那个 session 当初拿到的主线版本，所以只带过来它自己的改动。
  // 以前用的是我自己的起点：对方基于旧主线时，它的旧内容会把主线后来的改动冲掉。
  // 真实项目里主 session 为此另写了按块移植的脚本，还让每个子 session 在目录里存一份 .base 副本
  //
  // 主 session 这样拿来的文件，之后 commit 时记成「合并了那个 session 的这次提交」，
  // 所以可以先在自己的目录里拿来、测好，再提交；它不会再出现在待合并里
  //
  // 写了 hunks 时只拿对方改动里的那几块（块号看 diff(文件, to=对方)）：在对方的起点上只套用这几块，
  // 得到「只含这几块」的版本，再照常三方合并，主线后来的改动同样不会被冲掉。
  // 只拿了一部分时不算合过对方：它的提交还排着，剩下的以后还能拿，不要了就放弃
  syncFrom({ files, from, hunks }) {
    const repo = this.repo;
    const u = this.unit;
    const st = this.state;
    if (from === this.name) throw new MgError('from 写的是你自己。拿主线的新版本直接 sync，不写 from');
    if (!repo.git.tip(`refs/mg/ws/${from}`)) {
      const names = [...repo.git.refs('refs/mg/ws/')].map(([ref]) => ref.slice('refs/mg/ws/'.length));
      throw new MgError(`${from} 没有排着的提交。${names.length ? `有排着的提交的 session：${names.join('、')}` : '现在没有任何 session 有排着的提交'}`);
    }
    const scan = this.scan();
    let pend = repo.pendingList({ ws: from }).filter((p) => p.unit === u.name);
    if (files && files.length) {
      const want = new Set(this.pick(files, scan).ws);
      pend = pend.filter((p) => want.has(p.rel));
    }
    const out = { from, updated: [], merged: [], conflicts: [] };
    let partial = null; // 只拿了一部分的那个文件
    if (hunks && hunks.length) {
      if (!files || files.length !== 1 || pend.length > 1) throw new MgError('挑块合时 files 只写一个文件：块号是按文件编的');
      if (!pend.length) throw new MgError(`${from} 对 ${files[0]} 没有排着的改动`);
      const p = pend[0];
      const all = this.hunksOf(p);
      const nums = [...new Set(hunks.map(Number))].sort((a, b) => a - b);
      const bad = nums.filter((n) => !Number.isInteger(n) || n < 1 || n > all.length);
      if (bad.length) throw new MgError(`${from} 对 ${p.rel} 的改动一共 ${all.length} 块，没有第 ${bad.join('、')} 块。块号看 diff(文件, to="${from}")`);
      out.picked = { file: p.rel, hunks: nums, total: all.length };
      if (nums.length < all.length) {
        const empty = Buffer.alloc(0);
        const buf = applyHunks(p.baseBlob ? repo.blob(p.baseBlob) : empty, repo.blob(p.blob), nums.map((n) => all[n - 1]));
        partial = { rel: p.rel, blob: repo.git.hashBuffer(buf) };
      }
    }
    for (const p of pend.sort((a, b) => (a.rel < b.rel ? -1 : 1))) {
      const rel = p.rel;
      const mine = scan.get(rel) ?? null;
      const theirs = partial && partial.rel === rel ? partial.blob : p.blob;
      const r = { ...repo.merge3(mine, p.baseBlob, theirs, { mine: this.name, theirs: from }), mine, theirs };
      if (r.kind === 'direct') continue; // 对方相对它的起点没有改动
      // 这里不前移「我基于的版本」：拿来的是还没进主线的内容
      if (r.kind === 'theirs') { this.writeFile(rel, theirs); out.updated.push(rel); }
      else if (r.kind === 'merged') { this.writeFile(rel, r.blob); out.merged.push(rel); }
      else if (r.kind === 'conflict' && r.reason === 'content') {
        this.rememberMine(rel, mine);
        this.writeFile(rel, r.blob);
        out.conflicts.push({ file: rel, reason: r.reason, conflicts: r.conflicts, lines: r.lines || [], with: { author: from } });
      } else if (r.kind === 'conflict') {
        // 我删了它、它是二进制文件：目录里什么都没动，也就不算拿来了
        out.conflicts.push({ file: rel, reason: r.reason, conflicts: r.conflicts, lines: [], with: { author: from }, from });
        continue;
      }
      if (partial) continue; // 只拿了一部分：不记成拿来了整次提交
      // 记下拿来的是谁的哪个版本：主 session 提交时直接记成合过了；子 session 提交时随提交带上，主 session 合它时一起记。
      // 同一个文件可能先后从几个 session 拿，前面的放进 also
      const prev = st.resolving[rel];
      const also = prev ? [...(prev.also || []), { ws: prev.ws, blob: prev.blob, base: prev.base, commit: prev.commit }].filter((x) => x.ws !== from) : [];
      st.resolving[rel] = { ws: from, blob: theirs, base: p.baseBlob, commit: p.commit, also };
      out.adopted = this.isMain ? 'main' : 'worker';
    }
    this.save();
    return out;
  }

  // 某个 session 排着的、对一个文件的改动，切成编号的块。块号从 1 开始，和 diff(文件, to=那个 session) 显示的一致
  hunksOf(p) {
    const repo = this.repo;
    if ([p.baseBlob, p.blob].filter(Boolean).some((h) => isBinary(repo.blob(h)))) throw new MgError(`${p.rel} 是二进制文件，不能挑块`);
    return parseHunks(repo.git.diffBlobs(p.baseBlob ?? EMPTY_BLOB, p.blob, { context: 1 }));
  }

  // ----- merge（主 session 用）-----

  merge({ files, from, drop = false } = {}) {
    const repo = this.repo;
    repo.reload();
    if (!this.isMain) throw new MgError('merge 是主 session 用的。你的提交已经排在文件上，主 session 会来合。');
    const u = this.unit;
    const st = this.state;
    let pend = repo.pendingList(from ? { ws: from } : {}).filter((p) => p.unit === u.name);
    if (files && files.length) {
      const want = new Set(this.pick(files, this.scan()).ws);
      pend = pend.filter((p) => want.has(p.rel));
    }
    const groups = new Map();
    for (const p of pend) {
      if (!groups.has(p.ws)) groups.set(p.ws, []);
      groups.get(p.ws).push(p);
    }
    if (drop) return this.dropPending(groups, { files, from });

    const out = { merged: [], conflicts: [], blocked: [] };
    const touched = new Set();
    for (const [ws, list] of groups) {
      const items = list.map((p) => ({ rel: p.rel, path: p.path, mine: p.blob, base: p.baseBlob, landedFor: { ws, blob: p.blob, base: p.baseBlob, commit: p.commit }, alsoLanded: p.takes }));
      const subjects = [...new Set(list.map((p) => p.subject))].join('；');
      const res = repo.land({ items, author: ws, committer: this.name, message: `合并 ${ws}：${subjects}`, labels: { mine: ws, theirs: 'main' }, allowEmpty: true });
      if (res.ok) {
        out.merged.push({ ws, version: res.version, files: res.results.map((r) => ({ file: r.rel, how: r.kind })) });
        for (const r of res.results) touched.add(r.rel);
        continue;
      }
      // 自动合不了：把冲突放进主 session 自己的工作副本里，由它解决后再 commit
      const scan = this.scan();
      const dirty = list.filter((p) => (scan.get(p.rel) ?? null) !== this.reference(p.rel)).map((p) => p.rel);
      if (dirty.length) { out.blocked.push({ ws, files: dirty }); continue; }
      const conflictFiles = [];
      for (const r of res.results) {
        if (r.kind === 'conflict' && r.reason === 'content') {
          st.mine[r.rel] = r.theirs;
          this.writeFile(r.rel, r.blob);
          conflictFiles.push({ file: r.rel, conflicts: r.conflicts, lines: r.lines || [] });
        } else if (r.kind === 'conflict') {
          conflictFiles.push({ file: r.rel, conflicts: r.conflicts, lines: [], reason: r.reason });
        } else if (r.blob !== r.theirs) {
          this.writeFile(r.rel, r.blob);
        }
        if (r.theirs === null) delete st.base[r.rel];
        else st.base[r.rel] = { commit: res.tip, blob: r.theirs };
        st.resolving[r.rel] = { ws, blob: r.mine, base: r.base, commit: r.landedFor.commit, also: r.alsoLanded || [] };
      }
      out.conflicts.push({ ws, files: conflictFiles });
    }
    this.save();
    // 合进去的文件，如果主 session 自己没在改，就顺手更新到主线最新
    // 如果它自己也在改这些文件，结果要报告出来：合到一起了，还是撞上了
    const follow = [...touched].filter((rel) => !st.resolving[rel]);
    out.follow = follow.length ? this.sync({ files: follow.map((rel) => this.abs(rel)) }) : null;
    return out;
  }

  // 主 session 决定不要某些排着的提交：在主线上记一笔，它们不再出现在待合并里。
  // 提交它们的 session 下次 status 时会得知，改动仍留在它自己的目录里。
  // 真实项目里排着的提交只能合、不能退，几十个用完的子 session 的提交一直挂在待合并里，
  // 编排脚本只好自己按时间过滤、另记「已处理」
  dropPending(groups, { files, from }) {
    if (!from && !(files && files.length)) throw new MgError('放弃排着的提交时要写明 from（哪个 session 的）或 files（哪些文件），免得一下子全扔掉');
    const st = this.state;
    const out = { dropped: [], stillHere: [] };
    if (!groups.size) return out;
    const trailers = [];
    const parts = [];
    for (const [ws, list] of groups) {
      for (const p of list) {
        trailers.push(`Mg-Dropped: ${landedKey(ws, p.path, p.blob)}\t${p.commit}`);
        if (st.resolving[p.rel] && st.resolving[p.rel].ws === ws) {
          delete st.resolving[p.rel];
          out.stillHere.push(p.rel);
        }
      }
      parts.push(`${ws}：${[...new Set(list.map((p) => p.subject))].join('；')}`);
      out.dropped.push({ ws, files: list.map((p) => p.rel) });
    }
    const res = this.repo.land({ items: [], author: this.name, message: `放弃 ${parts.join('，')}`, trailers, allowEmpty: true });
    out.version = res.version;
    this.save();
    return out;
  }

  // ----- log / diff / restore -----

  // 写了 version 时只看那一个版本：完整的提交说明和全部文件。file 写成 v12 也算，像 git show v12
  log({ file, limit = 10, version } = {}) {
    const repo = this.repo;
    const T = repo.tip();
    if (!T) return { entries: [] };
    if (!version && file && /^v\d+$/.test(file) && !fs.existsSync(this.abs(file))) { version = file; file = undefined; }
    const entry = (e) => {
      const meta = parseBody(e.body);
      return { version: meta.version, author: meta.workspace || e.author, time: e.time, subject: meta.subject, text: meta.text, files: e.files };
    };
    if (version) {
      const m = /^v?(\d+)$/.exec(String(version));
      if (!m) throw new MgError(`log 的 version 写主线版本号，比如 v12，看不懂 ${version}`);
      const c = repo.commitOfVersion(Number(m[1]));
      return { file: null, full: true, entries: repo.git.logEntries(c, { limit: 1, withFiles: true }).map(entry) };
    }
    let p;
    if (file) {
      const r = this.resolve(file);
      p = r.kind === 'shared' ? r.path : repo.mainPath(this.unit, r.rel);
    }
    return { file: p || null, entries: repo.git.logEntries(T, { path: p, limit, withFiles: true }).map(entry) };
  }

  // 把「base / mine / main / vN / 某个 session 的名字」认成某个文件的一个版本
  blobAt(rel, spec) {
    const repo = this.repo;
    const u = this.unit;
    const p = repo.mainPath(u, rel);
    const at = (commit) => {
      const e = repo.git.lsTree(commit, [p]).get(p);
      return e ? e.blob : null;
    };
    if (spec === 'base') return this.state.base[rel] ? this.state.base[rel].blob : null;
    if (spec === 'mine') {
      if (this.state.mine[rel] === undefined) {
        throw new MgError(`${rel} 没有冲突前的内容可取：mine 只在 commit、sync 或 merge 对这个文件报过冲突之后才有。看现在的内容不用写版本，看上次提交或拿到的版本写 base`);
      }
      return this.state.mine[rel];
    }
    if (spec === 'main') return at(repo.tip());
    const m = /^v(\d+)$/.exec(spec);
    if (m) return at(repo.commitOfVersion(Number(m[1])));
    // 排着的提交里只有那个 session 提交过的文件。没有这个文件不等于「这个版本里它被删了」，所以报错，不当成删除
    const inQueue = (commit) => {
      const e = repo.git.lsTree(commit, [p]).get(p);
      if (!e) throw new MgError(`${spec} 里没有 ${rel}：这个 session 没有提交过它`);
      return e.blob;
    };
    const q = /^([A-Za-z0-9_-]+)#(\d+)$/.exec(spec);
    if (q) return inQueue(repo.wsCommit(q[1], Number(q[2])));
    // 存档里的路径是工作副本里的相对路径
    const sc = this.saveCommit(spec);
    if (sc) {
      const e = repo.git.lsTree(sc, [rel]).get(rel);
      return e ? e.blob : null;
    }
    const wsTip = repo.git.tip(`refs/mg/ws/${spec}`);
    if (wsTip) return inQueue(wsTip);
    const mySaves = this.saves();
    throw new MgError(`看不懂版本 ${spec}。可以写 base、mine、main、v12、某个 session 的名字（它最新排着的版本）、s3#4（s3 的第 4 次提交）、你的存档名${mySaves.length ? `（${mySaves.join('、')}）` : ''}或 s3/green（s3 的存档）`);
  }

  // 整份的版本（存档、某个 session 排着的提交）里有哪些文件：恢复整个目录时只动这些文件
  versionFiles(spec) {
    const repo = this.repo;
    const sc = this.saveCommit(spec);
    if (sc) return new Map([...repo.git.lsTree(sc)].map(([rel, e]) => [rel, e.blob]));
    const q = /^([A-Za-z0-9_-]+)#(\d+)$/.exec(spec);
    const c = q ? repo.wsCommit(q[1], Number(q[2])) : repo.git.tip(`refs/mg/ws/${spec}`);
    return c ? repo.unitTree(this.unit, c) : null;
  }

  // 共用文件的一个版本。共用文件全项目只有一份、直接记在主线上，所以它的版本只有主线上的那些：main 或 vN
  sharedBlobAt(p, spec = 'main') {
    const repo = this.repo;
    let commit;
    if (spec === 'main') commit = repo.tip();
    else {
      const m = /^v(\d+)$/.exec(spec);
      if (!m) throw new MgError(`共用文件的版本只能写 main 或 v 加数字，看不懂 ${spec}`);
      commit = repo.commitOfVersion(Number(m[1]));
    }
    const e = commit ? repo.git.lsTree(commit, [p]).get(p) : null;
    return e ? e.blob : null;
  }

  diff({ file, from, to, maxLines = 200 } = {}) {
    if (!file) throw new MgError('diff 需要指明文件');
    const repo = this.repo;
    const r = this.resolve(file);
    let name;
    let a;
    let b;
    let since;
    if (r.kind === 'shared') {
      // 共用文件没有「我拿到的版本」，默认拿磁盘上的那一份和主线上的最新版本比
      name = r.path;
      const f = path.join(repo.root, name);
      a = this.sharedBlobAt(name, from);
      b = to ? this.sharedBlobAt(name, to) : (fs.existsSync(f) ? repo.git.hashFiles([f])[0] : null);
      since = '主线上的版本';
    } else {
      name = r.rel;
      // to 写某个 session、不写 from：看它自己对这个文件改了什么（相对它当初拿到的版本），每块编号，挑块合时用
      if (to && !from && !this.saveCommit(to) && /^[A-Za-z0-9_-]+$/.test(to) && repo.git.tip(`refs/mg/ws/${to}`)) {
        const p = repo.pendingList({ ws: to }).find((x) => x.unit === this.unit.name && x.rel === name);
        if (p) {
          const hs = this.hunksOf(p);
          const out = [];
          let shown = 0;
          let used = 0;
          for (const [i, h] of hs.entries()) {
            if (used && used + h.lines.length + 1 > maxLines) break;
            out.push(`[${i + 1}] ${h.header}`, ...h.lines);
            used += h.lines.length + 1;
            shown++;
          }
          return { file: name, session: to, hunks: hs.length, shownHunks: shown, text: out.join('\n') };
        }
      }
      a = from ? this.blobAt(name, from) : this.reference(name);
      b = to ? this.blobAt(name, to) : (this.scan().get(name) ?? null);
      since = '上次提交或拿到的版本';
    }
    if (a === b) return { file: name, text: '', lines: 0, truncated: 0 };
    const raw = repo.git.diffBlobs(a ?? EMPTY_BLOB, b ?? EMPTY_BLOB).split('\n');
    const body = raw.slice(raw.findIndex((l) => l.startsWith('@@')));
    const shown = body.slice(0, maxLines);
    return { file: name, from: from || since, to: to || '当前内容', text: shown.join('\n'), lines: body.length, truncated: Math.max(0, body.length - shown.length) };
  }

  // 恢复一个共用文件：换成主线上的最新版本，或者某个历史版本。只动磁盘上的那一份，要记成新版本得再 commit。
  // 真实项目里主线九成的提交只改共用文件（笔记、脚本），这些文件误改、误删之后得有办法找回来
  restoreShared(p, version) {
    const repo = this.repo;
    const blob = this.sharedBlobAt(p, version || 'main');
    // 那个版本里没有这个文件时不动手：共用文件上可能有别人没提交的内容，不能因为写错一个版本号就把文件删了
    if (blob === null) throw new MgError(`${version && version !== 'main' ? version : '主线'}里没有 ${p}，没有东西可以恢复`);
    const latest = version && version !== 'main' ? this.sharedBlobAt(p) : blob;
    const f = path.join(repo.root, p);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, repo.blob(blob));
    return { restored: [p], version: version || null, overwriteWarning: [], shared: [{ file: p, old: blob !== latest }] };
  }

  restore({ file, version } = {}) {
    const st = this.state;
    const target = file ? this.resolve(file) : null;
    if (target && target.kind === 'shared') return this.restoreShared(target.path, version);
    const scan = this.scan();
    // 不写文件时只恢复已纳入版本的文件，新文件留着，和 git restore 一样。
    // 版本是存档或某个 session 排着的提交时，只动那份版本里有的文件（和现在一样的跳过），别的文件不动；
    // 版本是 mine 时，只动记着冲突前内容的文件
    let rels = target ? [target.rel] : this.changed(scan).filter((rel) => this.tracked(rel));
    if (!target && version) {
      const whole = version === 'mine' ? null : this.versionFiles(version);
      if (whole) rels = [...whole].filter(([rel, b]) => scan.get(rel) !== b).map(([rel]) => rel);
      else if (version === 'mine') rels = Object.keys(st.mine);
    }
    const out = { restored: [], version: version || null, overwriteWarning: [] };
    for (const rel of rels) {
      const blob = version ? this.blobAt(rel, version) : this.reference(rel);
      this.writeFile(rel, blob);
      // 换掉了内容，从别的 session 拿来的那份就不在了，不能再记成合过它
      delete st.resolving[rel];
      if (!version) delete st.mine[rel];
      if (version === 'mine') { delete st.mine[rel]; out.overwriteWarning.push(rel); }
      out.restored.push(rel);
    }
    this.save();
    return out;
  }
}
