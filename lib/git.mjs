// 对 git 底层命令的薄封装。只操作 .multigit/repo.git 这个裸仓库，不碰任何工作区。
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ZERO = '0'.repeat(40);
export const EMPTY_BLOB = 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391';

export class GitError extends Error {}

export class Git {
  constructor(gitDir) {
    this.gitDir = gitDir;
  }

  // ok: 允许的退出码数组，或 'any'
  raw(args, { input, env, ok = [0] } = {}) {
    const r = spawnSync(
      'git',
      [
        '--git-dir', this.gitDir,
        '-c', 'core.autocrlf=false',
        '-c', 'core.safecrlf=false',
        '-c', 'core.quotepath=false',
        ...args,
      ],
      // 路径一律按字面理解，文件名里的方括号、星号不当通配符
      { input, env: { ...process.env, GIT_LITERAL_PATHSPECS: '1', ...env }, maxBuffer: 1 << 28, windowsHide: true },
    );
    if (r.error) throw new GitError(`无法运行 git：${r.error.message}`);
    if (ok !== 'any' && !ok.includes(r.status)) {
      throw new GitError(`git ${args[0]} 失败（退出码 ${r.status}）：${r.stderr.toString().trim()}`);
    }
    return r;
  }

  text(args, opts) {
    return this.raw(args, opts).stdout.toString('utf8').trim();
  }

  static initBare(gitDir) {
    const r = spawnSync('git', ['init', '--bare', '-q', gitDir], { windowsHide: true });
    if (r.error) throw new GitError(`无法运行 git：${r.error.message}`);
    if (r.status !== 0) throw new GitError(`git init 失败：${r.stderr.toString().trim()}`);
    return new Git(gitDir);
  }

  // 按字节原样写入对象库，返回每个文件的 blob 哈希
  hashFiles(absPaths) {
    if (!absPaths.length) return [];
    const out = this.text(['hash-object', '-w', '--no-filters', '--stdin-paths'], { input: absPaths.join('\n') + '\n' });
    return out.split('\n').map((s) => s.trim());
  }

  hashBuffer(buf) {
    return this.text(['hash-object', '-w', '--stdin'], { input: buf });
  }

  catBlob(hash) {
    return this.raw(['cat-file', 'blob', hash]).stdout;
  }

  tip(ref) {
    const r = this.raw(['rev-parse', '-q', '--verify', `${ref}^{commit}`], { ok: 'any' });
    return r.status === 0 ? r.stdout.toString().trim() : null;
  }

  // 返回 Map: 路径 -> { mode, blob }。paths 可以是文件或目录前缀。
  lsTree(commit, paths) {
    // 路径都放在命令行上，Windows 的命令行最长三万多字符，一次提交上千个文件就放不下了：这时取整棵树再挑
    if (paths && paths.length && paths.reduce((n, p) => n + p.length + 1, 0) > 8000) {
      const want = new Set(paths);
      const out = new Map();
      for (const [p, v] of this.lsTree(commit)) {
        for (let q = p; q; q = q.includes('/') ? q.slice(0, q.lastIndexOf('/')) : '') {
          if (want.has(q)) { out.set(p, v); break; }
        }
      }
      return out;
    }
    const args = ['ls-tree', '-r', '-z', commit];
    if (paths && paths.length) args.push('--', ...paths);
    const out = this.raw(args).stdout.toString('utf8');
    const map = new Map();
    for (const rec of out.split('\0')) {
      if (!rec) continue;
      const tab = rec.indexOf('\t');
      const [mode, type, hash] = rec.slice(0, tab).split(' ');
      if (type !== 'blob') continue;
      map.set(rec.slice(tab + 1), { mode, blob: hash });
    }
    return map;
  }

  // 在 base 提交的目录树上替换或删除若干文件，返回新目录树的哈希。用临时索引，不碰任何工作区。
  buildTree(base, changes) {
    const idx = path.join(os.tmpdir(), `mg-index-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    const env = { GIT_INDEX_FILE: idx };
    try {
      if (base) this.raw(['read-tree', base], { env });
      else this.raw(['read-tree', '--empty'], { env });
      if (changes.length) {
        const input = changes
          .map((c) => (c.blob ? `${c.mode || '100644'} ${c.blob} 0\t${c.path}\0` : `0 ${ZERO}\t${c.path}\0`))
          .join('');
        this.raw(['update-index', '-z', '--index-info'], { env, input });
      }
      return this.text(['write-tree'], { env });
    } finally {
      for (const f of [idx, idx + '.lock']) {
        try { fs.unlinkSync(f); } catch { /* 不存在就算了 */ }
      }
    }
  }

  commitTree(tree, parents, message, author, committer = author) {
    const env = {
      GIT_AUTHOR_NAME: author,
      GIT_AUTHOR_EMAIL: `${author}@multigit`,
      GIT_COMMITTER_NAME: committer,
      GIT_COMMITTER_EMAIL: `${committer}@multigit`,
    };
    const args = ['commit-tree', tree];
    for (const p of parents) args.push('-p', p);
    args.push('-F', '-');
    return this.text(args, { env, input: message });
  }

  // 比较并交换：只有当 ref 仍指向 old 时才移动到 neu。old 为 null 表示 ref 必须还不存在。
  casRef(ref, neu, old) {
    const r = this.raw(['update-ref', ref, neu, old ?? ZERO], { ok: 'any' });
    return r.status === 0;
  }

  setRef(ref, neu) {
    this.raw(['update-ref', ref, neu]);
  }

  refs(prefix) {
    const out = this.text(['for-each-ref', '--format=%(refname)%09%(objectname)', prefix]);
    return out ? out.split('\n').map((l) => l.split('\t')) : [];
  }

  revCount(commit) {
    return Number(this.text(['rev-list', '--count', commit]));
  }

  // 单文件三方合并。返回 { conflicts: 冲突处数, content: Buffer }
  mergeBlobs(mine, base, theirs, labels, union = false) {
    const opts = ['-p', ...(union ? ['--union'] : []), ...labels.flatMap((l) => ['-L', l])];
    let r = null;
    if (Git.objectIds !== false) {
      r = this.raw(['merge-file', ...opts, '--object-id', mine, base, theirs], { ok: 'any' });
      // --object-id 是 git 2.43 才有的。旧版 git（Ubuntu 22.04、Debian 12 自带的）报用法错误，改用临时文件
      if (r.status === 129) { Git.objectIds = false; r = null; } else Git.objectIds = true;
    }
    if (!r) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mg-merge-'));
      try {
        const files = [mine, base, theirs].map((b, i) => {
          const f = path.join(dir, String(i));
          fs.writeFileSync(f, this.catBlob(b));
          return f;
        });
        r = this.raw(['merge-file', ...opts, ...files], { ok: 'any' });
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
    if (r.status === null || r.status < 0 || r.status >= 128) {
      throw new GitError(`git merge-file 失败：${r.stderr.toString().trim()}`);
    }
    return { conflicts: r.status, content: r.stdout };
  }

  // 提交列表，新的在前。每项 { hash, author, time, body, files }
  logEntries(ref, { path: p, limit, withFiles = false } = {}) {
    const args = ['log', '--format=%x1e%H%x1f%an%x1f%at%x1f%B%x1f'];
    if (withFiles) args.push('--name-only');
    if (limit) args.push('-n', String(limit));
    args.push(ref);
    if (p) args.push('--', p);
    const out = this.raw(args).stdout.toString('utf8');
    const list = [];
    for (const rec of out.split('\x1e')) {
      if (!rec.trim()) continue;
      const [hash, author, time, body, files = ''] = rec.split('\x1f');
      list.push({
        hash: hash.trim(),
        author,
        time: Number(time) * 1000,
        body,
        files: files.split('\n').map((s) => s.trim()).filter(Boolean),
      });
    }
    return list;
  }

  // 一条历史上的全部提交，连同每个提交改了哪些路径、改成了哪个 blob（删除时是 null）。新的在前。
  // 一次就拿全，免得每个文件单独起一个 git 进程：Windows 上起一个要二三十毫秒，真实仓库里主 session 的
  // status 曾因此要 7 秒
  // refs 可以是一个或几条历史，一次全取出来；每个提交带着 parents，调用方自己顺着找各条历史
  logRaw(refs) {
    const list0 = Array.isArray(refs) ? refs : [refs];
    if (!list0.length) return [];
    const out = this.raw(['log', '--format=%x1e%H%x1f%P%x1f%at%x1f%B%x1f', '--raw', '--no-abbrev', '--no-renames', '--root', '-z', ...list0]).stdout.toString('utf8');
    const list = [];
    for (const rec of out.split('\x1e')) {
      if (!rec.trim()) continue;
      const [hash, parents, time, body, raw = ''] = rec.split('\x1f');
      const changes = new Map();
      // -z 时每条是「:旧模式 新模式 旧 blob 新 blob 状态\0路径\0」
      const parts = raw.split('\0');
      for (let i = 0; i < parts.length - 1; i++) {
        const head = parts[i].replace(/^\s+/, '');
        if (!head.startsWith(':')) continue;
        const f = head.slice(1).split(' ');
        const p = parts[++i];
        changes.set(p, f[4] && f[4].startsWith('D') ? null : f[3]);
      }
      list.push({ hash: hash.replace(/\0/g, '').trim(), parents: parents.trim().split(' ').filter(Boolean), time: Number(time) * 1000, body, changes });
    }
    return list;
  }

  diffBlobs(a, b, { context } = {}) {
    const args = ['diff', '--no-color', '--no-ext-diff'];
    if (context !== undefined) args.push(`-U${context}`);
    return this.raw([...args, a, b], { ok: [0, 1] }).stdout.toString('utf8');
  }
}
