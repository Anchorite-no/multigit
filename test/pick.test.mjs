// 挑块合：只拿别的 session 对一个文件的改动里的几块。
// 真实项目里主 session 为此另写了按函数块移植的脚本（port_blocks.py），整份合并时还碰到过 21 处冲突
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { project, open, read, write, mainFile } from '../test-support/helpers.mjs';

const MG = fileURLToPath(new URL('../bin/mg.mjs', import.meta.url));
const LINES = Array.from({ length: 30 }, (_, i) => `line${i + 1}`);
const text = (lines, nl = '\n') => lines.map((l) => `${l}${nl}`).join('');
const change = (map, nl) => text(LINES.map((l, i) => map[i + 1] ?? l), nl);

function scene(nl = '\n') {
  const { root, repo } = project({ 'k.h': text(LINES, nl), 'other.h': 'o\n' });
  const main = open(repo, undefined, 'main');
  const s1 = open(repo);
  // s1 改了三处：第 3 行和第 27 行是好的，第 15 行是没用的实验
  write(s1, 'k.h', change({ 3: 'good-3', 15: 'experiment-15', 27: 'good-27' }, nl));
  s1.commit({ message: '两处优化，一处实验' });
  // 这期间主线往前走了
  write(main, 'k.h', change({ 9: 'main-9' }, nl));
  main.commit({ message: '主线的改动' });
  return { root, repo, main, s1 };
}

test('挑块合：只拿要的几块，主线后来的改动不会被冲掉，对方的提交还排着', () => {
  const { repo, main, s1 } = scene();
  const d = main.diff({ file: 'k.h', to: 's1' });
  assert.equal(d.session, 's1');
  assert.equal(d.hunks, 3);
  assert.match(d.text, /^\[1\] @@ /m);
  assert.match(d.text, /^\[2\] @@ [^\n]*\n line14\n-line15\n\+experiment-15\n line16$/m);
  const r = main.sync({ from: 's1', files: ['k.h'], hunks: [1, 3] });
  assert.deepEqual(r.picked, { file: 'k.h', hunks: [1, 3], total: 3 });
  assert.equal(read(main, 'k.h'), change({ 3: 'good-3', 9: 'main-9', 27: 'good-27' }));
  assert.deepEqual(main.status().taking, [], '只拿了一部分，不算拿来了整次提交');
  main.commit({ message: '采用 s1 的两处优化' });
  assert.equal(mainFile(repo, 'k.h'), change({ 3: 'good-3', 9: 'main-9', 27: 'good-27' }));
  assert.deepEqual(repo.pendingList({ ws: 's1' }).map((p) => p.rel), ['k.h'], 's1 的提交还排着');
  // 剩下的不要了：放弃。s1 的改动都还在它自己的目录里，同步以后只剩实验那一处算没提交
  main.merge({ from: 's1', drop: true });
  assert.deepEqual(s1.sync().conflicts, []);
  assert.equal(read(s1, 'k.h'), change({ 3: 'good-3', 9: 'main-9', 15: 'experiment-15', 27: 'good-27' }));
  assert.deepEqual(s1.status().modified, ['k.h']);
  assert.equal(s1.diff({ file: 'k.h' }).text.split('\n').filter((l) => /^[+-]/.test(l)).join('|'), '-line15|+experiment-15');
});

test('挑块合以后再整份合：已经拿过的块两边一样，不会冲突', () => {
  const { repo, main } = scene();
  main.sync({ from: 's1', files: ['k.h'], hunks: [2] });
  main.commit({ message: '先要实验那一块' });
  const m = main.merge({ from: 's1' });
  assert.deepEqual(m.conflicts, []);
  assert.equal(mainFile(repo, 'k.h'), change({ 3: 'good-3', 9: 'main-9', 15: 'experiment-15', 27: 'good-27' }));
  assert.deepEqual(repo.pendingList(), []);
});

test('挑了全部的块：和整份拿一样，提交后算合过', () => {
  const { repo, main } = scene();
  const r = main.sync({ from: 's1', files: ['k.h'], hunks: [3, 1, 2, 2] });
  assert.deepEqual(r.picked.hunks, [1, 2, 3]);
  assert.equal(r.adopted, 'main');
  main.commit({ message: '全要' });
  assert.deepEqual(repo.pendingList(), []);
});

test('CRLF 文件挑块以后仍然是 CRLF', () => {
  const { main } = scene('\r\n');
  main.sync({ from: 's1', files: ['k.h'], hunks: [3] });
  const got = read(main, 'k.h');
  assert.equal(got, change({ 9: 'main-9', 27: 'good-27' }, '\r\n'));
  assert.equal(got.replace(/\r\n/g, '').includes('\n'), false);
});

test('挑块时写错了说清楚', () => {
  const { main, s1 } = scene();
  assert.throws(() => main.sync({ hunks: [1] }), /写 from/);
  assert.throws(() => main.sync({ from: 's1', hunks: [1] }), /files 只写一个文件/);
  assert.throws(() => main.sync({ from: 's1', files: ['k.h'], hunks: [4] }), /一共 3 块，没有第 4 块/);
  assert.throws(() => main.sync({ from: 's1', files: ['other.h'], hunks: [1] }), /s1 对 other\.h 没有排着的改动/);
  assert.throws(() => main.diff({ file: 'other.h', to: 's1' }), /s1 里没有 other\.h：这个 session 没有提交过它/);
  assert.equal(read(s1, 'k.h').includes('experiment-15'), true);
});

test('命令行：diff --to 看块，sync --hunks 挑块', () => {
  const { root } = scene();
  const run = (...args) => spawnSync(process.execPath, [MG, '-C', root, '--ws', 'main', ...args], { encoding: 'utf8' });
  const d = run('diff', 'k.h', '--to', 's1');
  assert.match(d.stdout, /^s1 对 k\.h 的改动（相对它当初拿到的版本），共 3 块：/);
  const s = run('sync', 'k.h', '--from', 's1', '--hunks', '1,3');
  assert.equal(s.status, 0, s.stderr);
  assert.match(s.stdout, /从 s1 拿了 k\.h 的第 1、3 块（共 3 块）/);
  assert.match(s.stdout, /s1 的这次提交还排着/);
});
