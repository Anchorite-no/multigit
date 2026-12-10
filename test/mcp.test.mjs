// MCP 入口的测试：起两个进程冒充两个 session，按协议收发消息。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Repo } from '../lib/core.mjs';

const MCP = fileURLToPath(new URL('../mcp.mjs', import.meta.url));
const TEN = Array.from({ length: 10 }, (_, i) => `line${i + 1}\n`).join('');

function client(cwd) {
  const p = spawn(process.execPath, [MCP], { cwd, stdio: ['pipe', 'pipe', 'inherit'] });
  let buf = '';
  let id = 0;
  const waiting = new Map();
  p.stdout.on('data', (d) => {
    buf += d;
    for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
      const msg = JSON.parse(buf.slice(0, i));
      buf = buf.slice(i + 1);
      const w = waiting.get(msg.id);
      if (w) { waiting.delete(msg.id); w(msg); }
    }
  });
  const req = (method, params) => new Promise((resolve) => {
    const n = ++id;
    waiting.set(n, resolve);
    p.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: n, method, params })}\n`);
  });
  const tool = async (name, args = {}) => {
    const r = await req('tools/call', { name, arguments: args });
    return { text: r.result.content[0].text, isError: r.result.isError };
  };
  return {
    req,
    tool,
    notify: (method) => p.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method })}\n`),
    close: () => new Promise((resolve) => { p.on('exit', resolve); p.stdin.end(); }),
  };
}

test('MCP：两个 session 各有一个进程，各自绑定一个工作副本', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mg-mcp-'));
  fs.writeFileSync(path.join(root, 'kernel.h'), TEN);
  fs.writeFileSync(path.join(root, 'a.h'), 'a0\n');
  Repo.init(root);
  const a = client(root);
  const b = client(root);
  try {
    const init = await a.req('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } });
    assert.equal(init.result.protocolVersion, '2025-06-18');
    assert.equal(init.result.serverInfo.name, 'multigit');
    assert.ok(init.result.capabilities.tools);
    a.notify('notifications/initialized');
    await b.req('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } });

    const tools = (await a.req('tools/list', {})).result.tools;
    assert.deepEqual(tools.map((t) => t.name), ['status', 'commit', 'merge', 'sync', 'log', 'diff', 'restore']);
    for (const t of tools) assert.equal(t.inputSchema.type, 'object');
    // 平时用到的只有 message：project、role、unit 只在 status 上，别的工具上只多一个子代理才写的 workspace
    const props = Object.fromEntries(tools.map((t) => [t.name, Object.keys(t.inputSchema.properties).sort()]));
    assert.deepEqual(props.status, ['project', 'role', 'unit', 'workspace']);
    assert.deepEqual(props.commit, ['files', 'message', 'save', 'workspace']);
    assert.deepEqual(props.log, ['file', 'limit', 'workspace']);
    assert.ok(init.result.instructions.split('\n').length <= 5);

    // 还没调用 status 就提交：给出下一步该做什么
    const early = await a.tool('commit', { message: 'x' });
    assert.equal(early.isError, true);
    assert.match(early.text, /先调用 status/);

    const sa = await a.tool('status');
    const sb = await b.tool('status');
    assert.match(sa.text, /^工作副本 s1 · 目录 work\/s1 · 主线 v1/);
    assert.match(sb.text, /^工作副本 s2 · 目录 work\/s2 · 主线 v1/);

    fs.writeFileSync(path.join(root, 'work', 's1', 'kernel.h'), TEN.replace('line2\n', 'by-s1\n'));
    fs.writeFileSync(path.join(root, 'work', 's2', 'kernel.h'), TEN.replace('line9\n', 'by-s2\n'));
    const ca = await a.tool('commit', { message: 's1 改第 2 行' });
    assert.match(ca.text, /^已提交 v2 · 1 个文件/); // 一个进程只有一个工作副本时，回复不带副本名
    const cb = await b.tool('commit', { message: 's2 改第 9 行', files: ['kernel.h'] });
    assert.match(cb.text, /已与 s1 的 v2 自动合并/);

    // 再调用 status 不会新建工作副本
    assert.match((await a.tool('status')).text, /^工作副本 s1 /);
    const ya = await a.tool('sync');
    assert.match(ya.text, /更新 \(1\)\s+kernel\.h/);
    assert.equal(fs.readFileSync(path.join(root, 'work', 's1', 'kernel.h'), 'utf8'), TEN.replace('line2\n', 'by-s1\n').replace('line9\n', 'by-s2\n'));

    const log = await a.tool('log', { file: 'kernel.h' });
    assert.equal(log.text.split('\n').length, 3);

    const unknown = await a.req('nope/nope', {});
    assert.equal(unknown.error.code, -32601);
    assert.deepEqual((await a.req('ping', {})).result, {});
  } finally {
    await a.close();
    await b.close();
  }
});

test('MCP：换一个进程，按名字接回以前的工作副本', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mg-mcp-'));
  fs.writeFileSync(path.join(root, 'a.h'), 'a0\n');
  Repo.init(root);
  const a = client(root);
  await a.tool('status');
  fs.writeFileSync(path.join(root, 'work', 's1', 'a.h'), 'a1\n');
  await a.close();
  const b = client(root);
  try {
    const s = await b.tool('status', { workspace: 's1' });
    assert.match(s.text, /^工作副本 s1 /);
    assert.match(s.text, /已改未提交 \(1\)\s+a\.h/);
    assert.doesNotMatch(s.text, /刚建好/);
  } finally {
    await b.close();
  }
});

// 扮演会用 roots 报目录的客户端（Antigravity）：进程起在别的目录；第一次问 roots 给空列表并通知变了，之后给打开的项目
function rootsClient(cwd, project, env = {}) {
  const base = { ...process.env };
  delete base.MG_ROOT;
  delete base.MG_WORKSPACE;
  const p = spawn(process.execPath, [MCP], { cwd, env: { ...base, ...env }, stdio: ['pipe', 'pipe', 'inherit'] });
  const write = (m) => p.stdin.write(`${JSON.stringify(m)}\n`);
  let buf = '';
  let id = 0;
  let asks = 0;
  const waiting = new Map();
  p.stdout.on('data', (d) => {
    buf += d;
    for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
      const msg = JSON.parse(buf.slice(0, i));
      buf = buf.slice(i + 1);
      if (msg.method === 'roots/list') {
        asks += 1;
        write({ jsonrpc: '2.0', id: msg.id, result: { roots: asks === 1 ? [] : [{ uri: pathToFileURL(project).href }] } });
        if (asks === 1) write({ jsonrpc: '2.0', method: 'notifications/roots/list_changed' });
        continue;
      }
      const w = waiting.get(msg.id);
      if (w) { waiting.delete(msg.id); w(msg); }
    }
  });
  const req = (method, params) => new Promise((resolve) => { const n = ++id; waiting.set(n, resolve); write({ jsonrpc: '2.0', id: n, method, params }); });
  return {
    asks: () => asks,
    tool: async (name, args = {}) => { const r = await req('tools/call', { name, arguments: args }); return { text: r.result.content[0].text, isError: r.result.isError }; },
    start: async () => {
      await req('initialize', { protocolVersion: '2025-06-18', capabilities: { roots: { listChanged: true } }, clientInfo: { name: 'antigravity-client', version: 'v1.0.0' } });
      write({ jsonrpc: '2.0', method: 'notifications/initialized' });
    },
    close: () => new Promise((resolve) => { p.on('exit', resolve); p.stdin.end(); }),
  };
}

test('MCP：当前目录不在仓库里、客户端用 roots 报了打开的项目时（Antigravity 起服务时当前目录是它的安装目录），换到那个项目', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mg-roots-'));
  fs.writeFileSync(path.join(root, 'a.h'), 'a0\n');
  Repo.init(root);
  const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'mg-cwd-'));
  const c = rootsClient(elsewhere, root);
  try {
    await c.start();
    assert.match((await c.tool('status')).text, /^工作副本 s1 · 目录 work\/s1/);
    fs.writeFileSync(path.join(root, 'work', 's1', 'a.h'), 'a1\n');
    // 相对路径按换过去的项目解析，不按进程的当前目录
    assert.match((await c.tool('commit', { message: '改 a', files: ['a.h'] })).text, /^已提交 v2 · 1 个文件/);
    assert.equal(c.asks(), 2);
  } finally {
    await c.close();
  }
  assert.ok(!fs.existsSync(path.join(elsewhere, 'work')));

  // 根目录用 MG_ROOT 钉死了就不问 roots
  const pinned = rootsClient(elsewhere, root, { MG_ROOT: root });
  try {
    await pinned.start();
    assert.match((await pinned.tool('status', { workspace: 's1' })).text, /^工作副本 s1 /);
    assert.equal(pinned.asks(), 0);
  } finally {
    await pinned.close();
  }
});

test('MCP：roots 里也没有仓库时，照常报还没有仓库', async () => {
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'mg-cwd-'));
  const c = rootsClient(empty, empty, { MG_ROOTS_WAIT_MS: '50' });
  try {
    await c.start();
    const st = await c.tool('status');
    assert.equal(st.isError, true);
    assert.match(st.text, /这里还没有 multigit 仓库/);
  } finally {
    await c.close();
  }
});

test('MCP：打开的目录下一层有几个仓库时（比赛目录下每道题一个），用 project 或副本名选中一个，之后的调用沿用', async () => {
  const contest = fs.mkdtempSync(path.join(os.tmpdir(), 'mg-contest-'));
  for (const p of ['p1', 'p2']) {
    fs.mkdirSync(path.join(contest, p));
    fs.writeFileSync(path.join(contest, p, 'a.h'), `${p}\n`);
    Repo.init(path.join(contest, p));
  }
  fs.mkdirSync(path.join(contest, '.hidden'));
  // 进程起在比赛目录（Codex 桌面版的做法）；下一层就有仓库，不用等 roots
  const a = rootsClient(contest, contest);
  try {
    await a.start();
    const none = await a.tool('status');
    assert.equal(none.isError, true);
    assert.match(none.text, /下面有 2 个 multigit 仓库：p1、p2。调用 status 时用 project 写明/);
    const early = await a.tool('commit', { message: 'x' });
    assert.equal(early.isError, true);
    assert.match(early.text, /用 project 写明/);
    assert.equal((await a.tool('status', { project: 'nope' })).isError, true);

    const s = await a.tool('status', { project: 'p1' });
    assert.match(s.text, /^工作副本 s1 · 目录 p1\/work\/s1 · 主线 v1/); // 目录按打开的比赛目录写
    assert.match(s.text, /刚建好/);
    // 同一个 project 再调一次：还是那个副本，不再新建
    const again = await a.tool('status', { project: 'p1' });
    assert.match(again.text, /^工作副本 s1 /);
    assert.doesNotMatch(again.text, /刚建好/);
    // 之后的调用不用再写 project；相对路径按仓库根目录或比赛目录都认
    fs.writeFileSync(path.join(contest, 'p1', 'work', 's1', 'a.h'), 'p1 改了\n');
    assert.match((await a.tool('commit', { message: '改 a', files: ['p1/work/s1/a.h'] })).text, /^已提交 v2 · 1 个文件/);
    assert.equal((await a.tool('log', { file: 'a.h' })).text.split('\n').length, 2);

    // 换到另一道题
    assert.match((await a.tool('status', { project: 'p2' })).text, /^工作副本 s1 · 目录 p2\/work\/s1/);
    assert.match((await a.tool('status', { project: 'p2', workspace: 'only2' })).text, /^工作副本 only2 · 目录 p2\/work\/only2/);
    assert.ok(!fs.existsSync(path.join(contest, 'p1', '.multigit', 'ws', 'only2.json')));
  } finally {
    await a.close();
  }

  // 新进程只写副本名：只在一个仓库里有就直接接回；几个仓库里都有同名的，要写 project
  const b = rootsClient(contest, contest);
  try {
    await b.start();
    assert.match((await b.tool('status', { workspace: 'only2' })).text, /^工作副本 only2 · 目录 p2\/work\/only2/);
    assert.match((await b.tool('status', { workspace: 's1' })).text, /^工作副本 s1 · 目录 p2\/work\/s1/); // 已经在 p2 里，接着用 p2
    assert.equal(b.asks(), 0);
  } finally {
    await b.close();
  }
  const c = rootsClient(contest, contest);
  try {
    await c.start();
    const both = await c.tool('status', { workspace: 's1' });
    assert.equal(both.isError, true);
    assert.match(both.text, /用 project 写明/);
    assert.match((await c.tool('status', { project: path.join(contest, 'p1'), workspace: 's1' })).text, /^工作副本 s1 · 目录 p1\/work\/s1 · 主线 v2/);
  } finally {
    await c.close();
  }

  // Antigravity：进程起在别处，roots 报的是比赛目录
  const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'mg-cwd-'));
  const g = rootsClient(elsewhere, contest);
  try {
    await g.start();
    assert.match((await g.tool('status', { project: 'p1', workspace: 's1' })).text, /^工作副本 s1 · 目录 p1\/work\/s1/);
    assert.equal(g.asks(), 2);
  } finally {
    await g.close();
  }

  // 下一层只有一个仓库时不用写 project
  const solo = fs.mkdtempSync(path.join(os.tmpdir(), 'mg-contest-'));
  fs.mkdirSync(path.join(solo, 'only'));
  fs.writeFileSync(path.join(solo, 'only', 'a.h'), 'x\n');
  Repo.init(path.join(solo, 'only'));
  const d = rootsClient(solo, solo);
  try {
    await d.start();
    assert.match((await d.tool('status')).text, /^工作副本 s1 · 目录 only\/work\/s1/);
  } finally {
    await d.close();
  }
});

// 下面几个测试来自真实项目里出过的问题

test('MCP：Claude Code 的主会话和子代理共用一个进程，主会话什么都不用写，子代理写自己的 workspace', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mg-mcp-'));
  fs.writeFileSync(path.join(root, 'kernel.h'), TEN);
  fs.writeFileSync(path.join(root, 'NOTES.md'), 'n\n');
  Repo.init(root, { shared: ['NOTES.md'] });
  const p = client(root);
  try {
    await p.req('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'claude-code', version: '0' } });
    assert.match((await p.tool('status', { role: 'main' })).text, /^工作副本 main（主 session）/);
    // 子代理用同一个进程建自己的副本。0.1 这一下会把整个进程改绑到 h1 上；现在只告诉它之后要写名字
    const sub = await p.tool('status', { workspace: 'h1' });
    assert.match(sub.text, /^工作副本 h1 /);
    assert.match(sub.text, /不写 workspace 的调用算 main 的。你用 h1，之后每次调用都写 workspace:"h1"/);
    // 主会话不写名字照常用，提交记在 main 名下，不是最后调用 status 的子代理
    fs.writeFileSync(path.join(root, 'NOTES.md'), 'n2\n');
    const own = await p.tool('commit', { message: '主会话记笔记', files: ['NOTES.md'] });
    assert.match(own.text, /^\[main\] 已提交 v2/);
    fs.writeFileSync(path.join(root, 'work', 'h1', 'kernel.h'), TEN.replace('line2\n', 'by-h1\n'));
    assert.match((await p.tool('commit', { workspace: 'h1', message: 'h1 改第 2 行' })).text, /^\[h1\] 已提交 1 个文件（h1#1），排着等主 session 合并/);
    const st = await p.tool('status');
    assert.match(st.text, /^工作副本 main（主 session）/);
    assert.match(st.text, /待合并：1 个 session，1 个文件/);
    assert.match((await p.tool('log', { file: 'v2' })).text, /^\[main\] v2 {2}main /);
    // restore 会丢改动：几个副本共用服务时不写名字不猜，免得忘了写名字的子代理冲掉主会话的
    fs.writeFileSync(path.join(root, 'work', 'main', 'kernel.h'), 'main 没提交的改动\n');
    const guess = await p.tool('restore');
    assert.equal(guess.isError, true);
    assert.match(guess.text, /在给几个工作副本用（main、h1），restore 会丢掉没提交的改动，请写上 workspace/);
    assert.equal(fs.readFileSync(path.join(root, 'work', 'main', 'kernel.h'), 'utf8'), 'main 没提交的改动\n');
    assert.match((await p.tool('restore', { workspace: 'main' })).text, /^\[main\] /);
    assert.equal(fs.readFileSync(path.join(root, 'work', 'main', 'kernel.h'), 'utf8'), TEN);
  } finally {
    await p.close();
  }
});

test('MCP：project 写的就是当前仓库时照常用；没有仓库的项目不下发「不要用 git」', async () => {
  const contest = fs.mkdtempSync(path.join(os.tmpdir(), 'mg-contest-'));
  const root = path.join(contest, 'batcheddiaggmmem');
  fs.mkdirSync(root);
  fs.writeFileSync(path.join(root, 'a.h'), 'a\n');
  Repo.init(root);
  // 真实项目：MG_ROOT 钉在题目目录，提示词又要求「总是写 project」，6 个 session 的第一次调用全报错
  const c = rootsClient(contest, contest, { MG_ROOT: root });
  try {
    await c.start();
    assert.match((await c.tool('status', { project: 'batcheddiaggmmem' })).text, /^工作副本 s1 /);
  } finally {
    await c.close();
  }

  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'mg-cwd-'));
  const e = client(empty);
  try {
    const init = await e.req('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } });
    assert.match(init.result.instructions, /只有项目里有 \.multigit 目录时才使用/);
    assert.doesNotMatch(init.result.instructions, /不要对这些文件使用 git/);
  } finally {
    await e.close();
  }
  const r = client(root);
  try {
    const init = await r.req('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } });
    assert.match(init.result.instructions, /不要对这些文件使用 git/);
  } finally {
    await r.close();
  }
});

test('MCP：两个还活着的进程用同一个工作副本时提醒', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mg-mcp-'));
  fs.writeFileSync(path.join(root, 'a.h'), 'a\n');
  Repo.init(root);
  const a = client(root);
  const b = client(root);
  try {
    assert.doesNotMatch((await a.tool('status', { workspace: 'main_mod' })).text, /也在用/);
    assert.match((await b.tool('status', { workspace: 'main_mod' })).text, /注意：进程 \d+ 也在用这个工作副本/);
  } finally {
    await a.close();
    await b.close();
  }
});

test('MCP：绑定了一道题以后，写的副本名只在另一道题里有时，问清楚而不是悄悄打开另一道题的', async () => {
  // 以前先按副本名找仓库：绑定在 p1 的进程想在 p1 新建 s2，结果打开了 p2 里已有的 s2
  const contest = fs.mkdtempSync(path.join(os.tmpdir(), 'mg-contest-'));
  for (const p of ['p1', 'p2']) {
    fs.mkdirSync(path.join(contest, p));
    fs.writeFileSync(path.join(contest, p, 'a.h'), `${p}\n`);
    Repo.init(path.join(contest, p));
  }
  Repo.find(path.join(contest, 'p2')).openWorkspace({ name: 's2' });
  const c = rootsClient(contest, contest);
  try {
    await c.start();
    assert.match((await c.tool('status', { project: 'p1' })).text, /^工作副本 s1 · 目录 p1\/work\/s1/);
    const amb = await c.tool('status', { workspace: 's2' });
    assert.equal(amb.isError, true);
    assert.match(amb.text, /p1 里没有工作副本 s2，p2 里有。用那边的就调用 status 写 project:"p2"；要在 p1 里新建就写 project:"p1"/);
    assert.match((await c.tool('status', { workspace: 's2', project: 'p1' })).text, /^工作副本 s2 · 目录 p1\/work\/s2/);
  } finally {
    await c.close();
  }
});
