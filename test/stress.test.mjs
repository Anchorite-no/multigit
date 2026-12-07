// 真并发：几个独立的进程同时操作同一个仓库，就像几个 session 同时在干活。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Repo } from '../lib/core.mjs';
import { project, open, mainFile, ver, slotModel } from '../test-support/helpers.mjs';

const WORKER = fileURLToPath(new URL('../test-support/stress-worker.mjs', import.meta.url));

function run(args) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [WORKER, ...args.map(String)], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { err += d; });
    p.on('exit', (code) => resolve({ code, out: out.trim(), err: err.trim() }));
  });
}

function checkHistory(repo) {
  const n = ver(repo);
  for (let i = 1; i <= n; i++) {
    const c = repo.commitOfVersion(i);
    assert.equal(repo.git.revCount(c), i, `v${i} 指向的不是第 ${i} 个提交`);
  }
  const versions = repo.git.logEntries(repo.tip(), {}).map((e) => Number(/Mg-Version: (\d+)/.exec(e.body)[1]));
  assert.deepEqual(versions, Array.from({ length: n }, (_, i) => n - i), '版本号应该连续，没有重复也没有跳号');
  assert.equal(repo.git.raw(['fsck', '--strict', '--no-dangling'], { ok: 'any' }).status, 0, '仓库应当完好');
  return n;
}

test('六个进程同时新建工作副本，名字互不相同', async () => {
  const { root, repo } = project({ 'a.h': 'a\n' });
  const results = await Promise.all(Array.from({ length: 6 }, () => run([root, 'create', '-', 0, 0, 1])));
  for (const r of results) assert.equal(r.code, 0, r.err);
  const names = results.map((r) => JSON.parse(r.out).name).sort();
  assert.deepEqual(names, ['s1', 's2', 's3', 's4', 's5', 's6']);
  assert.deepEqual(repo.workspaceNames(), names);
});

test('四个进程同时反复提交同一个文件：改动一个不丢，版本号连续', async () => {
  const PEOPLE = 4;
  const ROUNDS = 6;
  const { zero, render, parse } = slotModel(PEOPLE, 1);
  const { root, repo } = project({ 'shared.txt': render(zero()) });
  const names = Array.from({ length: PEOPLE }, () => open(repo).name);
  const results = await Promise.all(names.map((name, i) => run([root, 'commit', name, i, ROUNDS, PEOPLE])));
  for (const r of results) assert.equal(r.code, 0, r.err);

  const final = parse(mainFile(repo, 'shared.txt'));
  names.forEach((name, i) => {
    assert.equal(final[i][0], `${name}-${ROUNDS - 1}`, `${name} 最后一次改动应该在主线上`);
    assert.equal(mainFile(repo, `own-${name}.txt`), `${ROUNDS - 1}\n`);
  });
  const n = checkHistory(repo);
  assert.equal(n, 1 + PEOPLE * ROUNDS, '每次提交正好产生一个版本');
});

test('有主 session：三个子进程不停提交，主 session 同时不停合并', async () => {
  const PEOPLE = 4; // 0 号是主 session，自己不改
  const ROUNDS = 6;
  const { zero, render, parse } = slotModel(PEOPLE, 1);
  const { root, repo } = project({ 'shared.txt': render(zero()) });
  const main = open(repo, undefined, 'main');
  const names = Array.from({ length: PEOPLE - 1 }, () => open(repo).name);

  let running = true;
  let merges = 0;
  const trouble = [];
  const workers = Promise.all(names.map((name, i) => run([root, 'queue', name, i + 1, ROUNDS, PEOPLE]))).then((r) => { running = false; return r; });
  // 主 session 在自己的进程里循环合并，中间让出时间片给子进程
  while (running) {
    const r = main.merge();
    merges += r.merged.length;
    if (r.conflicts.length || r.blocked.length) trouble.push(JSON.stringify(r));
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const results = await workers;
  for (const r of results) assert.equal(r.code, 0, r.err);
  const last = main.merge();
  if (last.conflicts.length || last.blocked.length) trouble.push(JSON.stringify(last));
  assert.deepEqual(trouble, [], '各人只改自己的行，不该出现冲突');
  assert.ok(merges + last.merged.length > 0);

  const final = parse(mainFile(repo, 'shared.txt'));
  names.forEach((name, i) => {
    assert.equal(final[i + 1][0], `${name}-${ROUNDS - 1}`, `${name} 最后一次改动应该在主线上`);
    assert.equal(mainFile(repo, `own-${name}.txt`), `${ROUNDS - 1}\n`);
  });
  assert.equal(main.status().pending.length, 0);
  checkHistory(repo);

  // 子 session 最后同步一次：目录和主线完全一致，没有残留的「已改未提交」
  for (const name of names) {
    const ws = new Repo(root).loadWorkspace(name);
    assert.deepEqual(ws.sync().conflicts, []);
    const st = ws.status();
    assert.deepEqual([st.modified, st.behind, st.queued], [[], [], []], `${name} 同步后应当干净`);
  }
});
