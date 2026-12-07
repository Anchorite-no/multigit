#!/usr/bin/env node
// MCP 入口，给 Agent 用。标准输入输出上按行收发 JSON-RPC，不依赖任何第三方库。
//
// 一个进程不一定只对应一个 session：Codex 每个 session 起一个进程，Claude Code 的主会话和它的子代理
// 却共用同一个进程。真实项目里曾经因为「谁最后调用 status 就绑定给谁」，主会话的提交记到了子代理名下，
// 子代理的 restore 冲掉了别人的成果。所以每个工具都能写 workspace；同一个进程里用过两个以上的工作副本之后，
// 不写 workspace 的调用会报错，而不是猜一个。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { Repo, MgError } from './lib/core.mjs';
import { GitError } from './lib/git.mjs';
import * as F from './lib/format.mjs';

const pkg = JSON.parse(fs.readFileSync(fileURLToPath(new URL('./package.json', import.meta.url)), 'utf8'));
let startDir = process.env.MG_ROOT || process.cwd();
// 找工作副本、解析相对路径时参考的目录：平时就是进程的当前目录，按 roots 换了项目以后是那个项目
let workDir = process.cwd();
const hasRepo = (dir) => { try { Repo.find(dir); return true; } catch { return false; } };
const isRepoRoot = (dir) => fs.existsSync(path.join(dir, '.multigit', 'config.json'));
// 往上找不到仓库时，下一层子目录里的仓库也算：从比赛目录打开，每道题一个仓库
function childRepos(dir) {
  let list;
  try { list = fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; }
  return list.filter((e) => e.isDirectory() && !e.name.startsWith('.') && isRepoRoot(path.join(dir, e.name)))
    .map((e) => path.join(dir, e.name)).sort();
}
const hasRepoNear = (dir) => hasRepo(dir) || childRepos(dir).length > 0;

// 客户端用 MCP 的 roots 告诉服务打开的是哪个目录。Antigravity 起服务时当前目录是它自己的安装目录，
// 打开的文件夹只在 roots 里（2026-11-20 实测：连上时先给空列表，紧跟着通知变了，再问就是打开的文件夹）。
// 根目录没用 MG_ROOT 钉死、当前目录往上和下一层都找不到仓库时，换到 roots 里第一个找得到仓库的目录。
// 工具调用最多等 ROOTS_WAIT_MS，等 roots 到了再做
const PINNED = Boolean(process.env.MG_ROOT);
const ROOTS_WAIT_MS = Number(process.env.MG_ROOTS_WAIT_MS) > 0 ? Number(process.env.MG_ROOTS_WAIT_MS) : 2500; // MG_ROOTS_WAIT_MS 只给测试用
let useRoots = false;
let rootsSettled = false;
let settleRoots;
const rootsReady = new Promise((r) => { settleRoots = () => { rootsSettled = true; r(); }; });
const asking = new Map(); // 发给客户端的请求：编号 → 收到回复时调用
let asked = 0;
const askClient = (method, params = {}) => new Promise((resolve) => {
  const id = `mg-${++asked}`;
  asking.set(id, resolve);
  send({ jsonrpc: '2.0', id, method, params });
});
async function refreshRoots() {
  if (!useRoots || hasRepoNear(startDir)) return;
  const res = await askClient('roots/list');
  const dirs = (res?.result?.roots || []).map((r) => { try { return String(r.uri).startsWith('file:') ? fileURLToPath(r.uri) : null; } catch { return null; } }).filter(Boolean);
  if (!dirs.length) return; // 先给的空列表：等它通知 roots 变了再问
  const pick = dirs.find(hasRepoNear);
  if (pick && !hasRepoNear(startDir)) {
    startDir = workDir = pick;
    debug({ event: 'roots', startDir });
  }
  if (!rootsSettled) settleRoots();
}

// multigit 常被注册成全局 MCP，对没有仓库的项目也会起。那里不能说「不要用 git」，只说什么时候才用这些工具
const INSTRUCTIONS = [
  '本项目的版本由 multigit 管理，它是精确到文件级的 git。不要对这些文件使用 git 命令。',
  '开始工作前调用 status：它会告诉你自己的源码目录，只在那个目录里改源码。',
  '你是子代理，或者和别的 session 共用这个 MCP 服务（Claude Code 的子代理和主会话共用一个）时，每次调用都写上自己的 workspace。',
  '一个改动做完后调用 commit，写一句改了什么、为什么。不写 files 时提交改过的已有文件；新文件要在 files 里写明（可以写目录）。',
  '笔记、脚本这类全项目共用的文件直接改，commit 时写明文件名。',
  '想留住测过的那一版再试别的改法，用 commit 的 save 存档（只给自己，不排队），试坏了 restore 回存档。',
  '想用别人的成果，或者准备修改大家都在改的文件之前，调用 sync。commit 或 sync 报告冲突时，文件里有标准冲突标记，解决后再 commit。',
  '打开的目录下一层有几个仓库时（比如比赛目录下每道题一个），第一次调用写 project。',
].join('\n');
const INSTRUCTIONS_NO_REPO = '只有项目里有 .multigit 目录时才使用 multigit 的工具；没有就忽略它们，照常用 git。';

const str = { type: 'string' };
const files = { type: 'array', items: str, description: '文件或目录。相对你的源码目录、相对项目根目录或绝对路径都可以' };
const common = {
  workspace: { ...str, description: '你的工作副本名。子代理每次调用都要写；只有你一个 session 用这个 MCP 服务时可以不写' },
  project: { ...str, description: '仓库在打开的目录下一层时（比如比赛目录下每道题一个），写那个子目录名或绝对路径' },
};
const schema = (props = {}, required) => ({ type: 'object', properties: { ...props, ...common }, ...(required ? { required } : {}) });

const TOOLS = [
  {
    name: 'status',
    description: '我的源码目录在哪；我改了哪些文件；主线上有什么新东西。主 session 还能看到各 session 排着等合并的提交。开始工作前先调用一次；写一个还不存在的 workspace 名字就按这个名字新建。',
    inputSchema: schema({
      role: { type: 'string', enum: ['main', 'worker'], description: '你是负责合并的主 session 时写 main' },
      unit: { ...str, description: '项目里有多个单元时，指明在哪一个里工作' },
    }),
  },
  {
    name: 'commit',
    description: '提交我改过的文件，只涉及这些文件。没有主 session 时直接进主线，同一个文件被别人改过会自动合并；有主 session 时排着等它来合。不写 files 时提交改过的已有文件，新文件要写明。写 save 时改为存档：给我源码目录里现在的全部文件存一份快照，只给自己用，不排队、不进主线。',
    inputSchema: schema({
      message: { ...str, description: '一句话：改了什么、为什么。存档时可以不写' },
      files: { ...files, description: '只提交这些文件或目录。新文件、笔记脚本这类共用文件必须写明' },
      save: { ...str, description: '存档名，比如 green（测过的那一版）。之后 restore 或 diff 的版本写这个名字' },
    }),
  },
  {
    name: 'merge',
    description: '主 session 用：把排着的提交合进主线，可以只合某些文件，或只合某个 session 的。写 drop 时改为放弃这些提交，它们不再出现在待合并里。想先在自己目录里试，用 sync 的 from。',
    inputSchema: schema({
      files,
      from: { ...str, description: '只处理这个 session 的提交' },
      drop: { type: 'boolean', description: '放弃而不是合并。必须同时写 from 或 files' },
    }),
  },
  {
    name: 'sync',
    description: '把主线上的新版本合进我的工作副本，我没提交的改动会保留。写 from 时改为拿某个 session 还没合进主线的改动，只带它自己改的部分；再写 hunks 时只拿其中几块（块号看 diff(文件, to=那个 session)），files 只写一个文件。',
    inputSchema: schema({
      files,
      from: { ...str, description: '某个 session 的名字' },
      hunks: { type: 'array', items: { type: 'number' }, description: '只拿对方对这个文件的改动里的这几块，比如 [1, 3]' },
    }),
  },
  {
    name: 'log',
    description: '某个文件或整条主线的提交记录：版本号、谁、什么时候、说明。写 version 时看那一个版本的完整说明和全部文件。',
    inputSchema: schema({ file: str, limit: { type: 'number', description: '最多几条，默认 10' }, version: { ...str, description: '主线版本号，比如 v12' } }),
  },
  {
    name: 'diff',
    description: '看一个文件的改动。默认是我相对上次提交或拿到的版本的改动；只写 to 为某个 session 时，看它自己对这个文件改了什么，每块编号，挑块合时用。from 和 to 可以写 base、mine（冲突前我的内容）、main、v12、某个 session 的名字、s3#4（s3 的第 4 次提交）、我的存档名或 s3/green（别人的存档）。共用文件默认和主线上的最新版本比，版本只能写 main 或 v12。',
    inputSchema: schema({ file: str, from: str, to: str }, ['file']),
  },
  {
    name: 'restore',
    description: '把文件恢复成上次提交或拿到的内容，丢掉没提交的改动。version 写法同 diff。不写文件就是我的源码目录里全部改过的已有文件，新文件不动；version 写存档名时整个回到那份存档。共用文件要写明文件名，恢复成主线上的最新版本或 v12 这样的历史版本，误删的也能找回来。',
    inputSchema: schema({ file: str, version: str }),
  },
];

const samePath = (x, y) => (process.platform === 'win32' ? x.toLowerCase() === y.toLowerCase() : x === y);
const relUnder = (root, dir) => { const r = path.relative(root, dir); return r === '' || (!r.startsWith('..') && !path.isAbsolute(r)) ? r : null; };

// 这个进程绑定的默认工作副本，以及它用过的全部工作副本（键是「仓库根、名字」）
let bound = null;
let boundRoot = null;
const used = new Map();

// 排查用：设了 MG_DEBUG_LOG 就把进程的启动和每次工具调用记到那个文件里
function debug(event) {
  if (!process.env.MG_DEBUG_LOG) return;
  try {
    fs.appendFileSync(process.env.MG_DEBUG_LOG, `${JSON.stringify({ time: new Date().toISOString(), pid: process.pid, ppid: process.ppid, ...event })}\n`);
  } catch { /* 记不下来不影响干活 */ }
}
debug({ event: 'start', cwd: process.cwd(), startDir });

function remember(repo, ws) {
  used.set(`${repo.root}\t${ws.name}`, ws.name);
  if (!bound) { bound = ws.name; boundRoot = repo.root; }
}

// 记下这个工作副本正被本进程使用。别的还活着的进程最近也在用它时，返回一句提醒
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
function claim(ws) {
  const h = ws.state.holder;
  const now = Date.now();
  let other = null;
  if (h && h.pid !== process.pid && h.host === os.hostname() && now - (h.time || 0) < 2 * 3600 * 1000 && alive(h.pid)) other = h;
  if (!h || h.pid !== process.pid || now - (h.time || 0) > 60000 || other) {
    ws.state.holder = { pid: process.pid, host: os.hostname(), time: now };
    try { ws.save(); } catch { /* 记不下来不影响这次调用 */ }
  }
  return other;
}

// 这次调用用哪个工作副本
function choose(repo, name, a) {
  if (a.workspace) {
    if (name === 'status') {
      const r = repo.openWorkspace({ name: a.workspace, role: a.role, unit: a.unit, cwd: workDir });
      remember(repo, r.ws);
      return r;
    }
    const ws = repo.loadWorkspace(a.workspace);
    remember(repo, ws);
    return { ws, created: false };
  }
  const names = [...used.values()];
  if (names.length > 1) {
    throw new MgError(`这个 MCP 服务已经被几个工作副本用过（${names.join('、')}），分不清这次是谁在调用。请在调用里写 workspace。Claude Code 的主会话和子代理共用一个 MCP 服务，各自每次都要写自己的 workspace；最早用这个服务的是 ${bound}。`);
  }
  if (bound && samePath(repo.root, boundRoot)) return { ws: repo.loadWorkspace(bound), created: false };
  if (name === 'status') {
    const hint = !a.role ? (process.env.MG_WORKSPACE || (repo.findWorkspaceByDir(workDir) || {}).name) : undefined;
    const r = repo.openWorkspace({ name: hint, role: a.role, unit: a.unit, cwd: workDir });
    remember(repo, r.ws);
    return r;
  }
  const ws = process.env.MG_WORKSPACE ? repo.loadWorkspace(process.env.MG_WORKSPACE) : repo.findWorkspaceByDir(workDir);
  if (!ws) throw new MgError('你还没有工作副本。先调用 status，它会给你建一个，并告诉你源码目录在哪；接着用以前的就在调用里写 workspace。');
  remember(repo, ws);
  return { ws, created: false };
}

// 每个仓库只建一个 Repo 对象：它记着读过的文件内容、算过的哈希和合并结果，MCP 进程是长驻的，第二次 status 起快得多
const repos = new Map();
function repoAt(dir) {
  const r = Repo.find(dir);
  const old = repos.get(r.root);
  if (old) { old.reload(); return old; }
  repos.set(r.root, r);
  return r;
}

// 这次调用用哪个仓库。写了 project 就用那里的；否则从当前目录往上找，找不到再看下一层子目录。
// 有几个仓库时：绑定过的接着用绑定的那个；还没绑定时，写的副本只在其中一个里有就用那个；只有一个仓库就用它
function pickRepo(a) {
  if (a.project) {
    // 写的就是当前这个仓库（目录名或路径）：照常用。真实项目的提示词要求「总是写 project」，
    // 而 MCP 进程本来就开在那道题的目录里，按 project 再往下找一层就找不到了
    if (hasRepo(startDir)) {
      const cur = repoAt(startDir);
      if (samePath(path.basename(cur.root), a.project) || samePath(path.resolve(startDir, a.project), cur.root)) return cur;
    }
    const dir = path.resolve(startDir, a.project);
    if (!fs.existsSync(dir)) {
      const kids = childRepos(startDir).map((d) => path.basename(d));
      throw new MgError(`没有 ${a.project} 这个目录（相对 ${startDir} 找的）。${kids.length ? `这里的仓库有：${kids.join('、')}` : ''}`);
    }
    return repoAt(dir);
  }
  const roots = hasRepo(startDir) ? [repoAt(startDir).root] : childRepos(startDir);
  if (!roots.length) return Repo.find(startDir); // 照常报还没有仓库
  const has = (d) => a.workspace && fs.existsSync(path.join(d, '.multigit', 'ws', `${a.workspace}.json`));
  if (boundRoot) {
    // 绑定的仓库里没有这个副本、别的仓库里恰好有：说不清是要在这里新建，还是要用那边的
    const elsewhere = roots.filter((d) => !samePath(d, boundRoot) && has(d));
    if (a.workspace && !has(boundRoot) && elsewhere.length) {
      throw new MgError(`${path.basename(boundRoot)} 里没有工作副本 ${a.workspace}，${elsewhere.map((d) => path.basename(d)).join('、')} 里有。用那边的就写 project:"${path.basename(elsewhere[0])}"；要在 ${path.basename(boundRoot)} 里新建就写 project:"${path.basename(boundRoot)}"`);
    }
    return repoAt(boundRoot);
  }
  const own = roots.filter(has);
  if (own.length === 1) return repoAt(own[0]);
  if (roots.length === 1) return repoAt(roots[0]);
  const names = roots.map((d) => path.basename(d));
  throw new MgError(`${startDir} 下面有 ${roots.length} 个 multigit 仓库：${names.join('、')}。调用 status 时用 project 写明在哪一个里工作，比如 status({project:"${names[0]}"})。`);
}

function call(name, a) {
  if (!TOOLS.some((t) => t.name === name)) throw new MgError(`没有 ${name} 这个工具`);
  const repo = pickRepo(a);
  const { ws, created } = choose(repo, name, a);
  ws.cwd = workDir;
  const other = claim(ws);
  if (name === 'status') {
    const s = ws.status();
    if (other) s.holder = other;
    // 打开的目录不在仓库里（仓库在下一层）：源码目录按打开的目录写，免得被当成相对它的路径
    if (relUnder(repo.root, workDir) === null) {
      const rel = relUnder(workDir, s.dir);
      s.relDir = rel ? rel.split(path.sep).join('/') : s.dir;
    }
    return F.fmtStatus(s, { created });
  }
  let text;
  switch (name) {
    case 'commit': text = F.fmtCommit(ws.commit({ message: a.message, files: a.files, save: a.save })); break;
    case 'merge': text = F.fmtMerge(ws.merge({ files: a.files, from: a.from, drop: a.drop === true })); break;
    case 'sync': text = F.fmtSync(ws.sync({ files: a.files, from: a.from, hunks: a.hunks })); break;
    case 'log': text = F.fmtLog(ws.log({ file: a.file, limit: a.limit || 10, version: a.version })); break;
    case 'diff': text = F.fmtDiff(ws.diff({ file: a.file, from: a.from, to: a.to })); break;
    default: text = F.fmtRestore(ws.restore({ file: a.file, version: a.version }));
  }
  // 每条回复都写明是哪个工作副本：几个 session 共用一个服务时，一眼能看出是不是自己的
  const warn = other ? `注意：进程 ${other.pid} 也在用工作副本 ${ws.name}，一个工作副本只能给一个 session 用。\n` : '';
  return `${warn}[${ws.name}] ${text}`;
}

function send(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

async function handle(msg) {
  const { id, method, params = {} } = msg;
  const reply = (result) => { if (id !== undefined) send({ jsonrpc: '2.0', id, result }); };
  switch (method) {
    case 'initialize': {
      debug({ event: 'initialize', client: params.clientInfo, protocolVersion: params.protocolVersion });
      const near = hasRepoNear(startDir);
      useRoots = !PINNED && !near && Boolean(params.capabilities?.roots);
      if (useRoots) setTimeout(() => { if (!rootsSettled) settleRoots(); }, ROOTS_WAIT_MS).unref();
      else settleRoots();
      return reply({
        protocolVersion: params.protocolVersion || '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'multigit', version: pkg.version },
        instructions: near ? INSTRUCTIONS : INSTRUCTIONS_NO_REPO,
      });
    }
    case 'notifications/initialized':
    case 'notifications/roots/list_changed':
      return refreshRoots();
    case 'ping':
      return reply({});
    case 'tools/list':
      return reply({ tools: TOOLS });
    case 'tools/call': {
      let text;
      let isError = false;
      if (useRoots) await rootsReady;
      try {
        text = call(params.name, params.arguments || {});
      } catch (e) {
        isError = true;
        text = e instanceof MgError || e instanceof GitError ? e.message : `multigit 内部出错：${e.stack || e.message}`;
      }
      debug({ event: 'call', tool: params.name, args: params.arguments, bound, isError });
      return reply({ content: [{ type: 'text', text }], isError });
    }
    default:
      if (id !== undefined && !String(method).startsWith('notifications/')) {
        send({ jsonrpc: '2.0', id, error: { code: -32601, message: `不支持的方法：${method}` } });
      }
      return undefined;
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: '收到的不是合法的 JSON' } });
  }
  // 客户端对我们发过去的请求（roots/list）的回复
  if (msg && msg.method === undefined && asking.has(msg.id)) { const done = asking.get(msg.id); asking.delete(msg.id); return done(msg); }
  handle(msg).catch((e) => { if (msg && msg.id !== undefined) send({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: String(e.message || e) } }); });
});
