// 不变量测试。编号对应设计稿第 8 节。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Repo, MgError } from '../lib/core.mjs';

const TEN = Array.from({ length: 10 }, (_, i) => `line${i + 1}\n`).join('');
const edit = (text, n, to) => text.replace(`line${n}\n`, `${to}\n`);

function project(files, opts) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mg-test-'));
  for (const [p, c] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, p)), { recursive: true });
    fs.writeFileSync(path.join(root, p), c);
  }
  const { repo } = Repo.init(root, opts);
  return { root, repo };
}
const basic = () => project({ 'kernel.h': TEN, 'a.h': 'a0\n', 'b.h': 'b0\n' });
const open = (repo, name, role) => repo.openWorkspace({ name, role }).ws;
const read = (ws, rel) => fs.readFileSync(ws.abs(rel), 'utf8');
const write = (ws, rel, c) => {
  fs.mkdirSync(path.dirname(ws.abs(rel)), { recursive: true });
  fs.writeFileSync(ws.abs(rel), c);
};
const mainBuf = (repo, p) => {
  const e = repo.git.lsTree(repo.tip(), [p]).get(p);
  return e ? repo.git.catBlob(e.blob) : null;
};
const mainFile = (repo, p) => {
  const b = mainBuf(repo, p);
  return b === null ? null : b.toString('utf8');
};
const ver = (repo) => repo.version(repo.tip());

test('初始化：导入现有文件，工作副本拿到主线内容', () => {
  const { root, repo } = basic();
  assert.equal(ver(repo), 1);
  const s1 = open(repo);
  const s2 = open(repo);
  assert.equal(s1.name, 's1');
  assert.equal(s2.name, 's2');
  assert.equal(s1.dir, path.join(root, 'work', 's1'));
  assert.equal(read(s1, 'kernel.h'), TEN);
  assert.equal(read(s2, 'a.h'), 'a0\n');
  assert.deepEqual(s1.status().modified, []);
  assert.throws(() => Repo.init(root), MgError);
  // 按名字接回同一个工作副本
  assert.equal(repo.openWorkspace({ name: 's1' }).created, false);
});

test('不变量 1、2：提交只动列出的文件，内容逐字节一致', () => {
  const { repo } = basic();
  const s1 = open(repo);
  const s2 = open(repo);
  const crlf = 'x\r\ny\r\n\tz';
  write(s1, 'a.h', crlf);
  const r1 = s1.commit({ message: '改 a' });
  assert.equal(r1.kind, 'landed');
  assert.equal(r1.version, 2);
  write(s2, 'b.h', 'b1\n');
  write(s2, 'kernel.h', edit(TEN, 5, 'not committed'));
  const r2 = s2.commit({ message: '改 b', files: ['b.h'] });
  assert.equal(r2.kind, 'landed');
  assert.deepEqual(repo.git.logEntries(repo.tip(), { limit: 1, withFiles: true })[0].files, ['b.h']);
  assert.ok(mainBuf(repo, 'a.h').equals(Buffer.from(crlf)));
  assert.equal(mainFile(repo, 'b.h'), 'b1\n');
  assert.equal(mainFile(repo, 'kernel.h'), TEN, '没列出的文件不能进主线');
  assert.deepEqual(s2.status().modified, ['kernel.h'], '没提交的改动还在');
});

test('同一个文件改不同的行：后提交的一方自动合并', () => {
  const { repo } = basic();
  const s1 = open(repo);
  const s2 = open(repo);
  write(s1, 'kernel.h', edit(TEN, 2, 'by-s1'));
  assert.equal(s1.commit({ message: 's1 改第 2 行' }).files[0].how, 'direct');
  write(s2, 'kernel.h', edit(TEN, 9, 'by-s2'));
  const r = s2.commit({ message: 's2 改第 9 行' });
  assert.equal(r.kind, 'landed');
  assert.equal(r.files[0].how, 'merged');
  assert.equal(r.files[0].with.author, 's1');
  const both = edit(edit(TEN, 2, 'by-s1'), 9, 'by-s2');
  assert.equal(mainFile(repo, 'kernel.h'), both);
  assert.equal(read(s2, 'kernel.h'), both, '合并结果写回工作副本');
  assert.deepEqual(s2.status().modified, []);
});

test('不变量 3（提交时）：改同一行会冲突，整组不进主线，原始内容可以取回', () => {
  const { repo } = basic();
  const s1 = open(repo);
  const s2 = open(repo);
  write(s1, 'kernel.h', edit(TEN, 2, 'AAA'));
  s1.commit({ message: 's1' });
  const mine = edit(TEN, 2, 'BBB');
  write(s2, 'kernel.h', mine);
  write(s2, 'b.h', 'b-s2\n');
  const r = s2.commit({ message: 's2' });
  assert.equal(r.kind, 'conflict');
  assert.equal(r.files[0].file, 'kernel.h');
  assert.equal(r.files[0].conflicts, 1);
  assert.equal(ver(repo), 2, '主线没有前进');
  assert.equal(mainFile(repo, 'b.h'), 'b0\n', '同一组里没冲突的文件也不进');
  assert.match(read(s2, 'kernel.h'), /^<<<<<<< s2$/m);
  assert.equal(read(s2, 'b.h'), 'b-s2\n');
  assert.equal(s2.commit({ message: '没解决就再提交' }).kind, 'unresolved');
  s2.restore({ file: 'kernel.h', version: 'mine' });
  assert.equal(read(s2, 'kernel.h'), mine, '冲突前的内容原样取回');
  const resolved = edit(TEN, 2, 'AAA+BBB');
  write(s2, 'kernel.h', resolved);
  const r2 = s2.commit({ message: '解决冲突' });
  assert.equal(r2.kind, 'landed');
  assert.equal(mainFile(repo, 'kernel.h'), resolved);
  assert.equal(mainFile(repo, 'b.h'), 'b-s2\n');
});

test('不变量 3（同步时）：没提交的改动不会丢', () => {
  const { repo } = basic();
  const s1 = open(repo);
  const s2 = open(repo);
  const s3 = open(repo);
  write(s1, 'a.h', 'a1\n');
  write(s1, 'kernel.h', edit(TEN, 2, 'by-s1'));
  s1.commit({ message: 's1' });

  write(s2, 'kernel.h', edit(TEN, 9, 'by-s2'));
  const r = s2.sync();
  assert.deepEqual(r.updated, ['a.h']);
  assert.deepEqual(r.merged, ['kernel.h']);
  assert.equal(read(s2, 'a.h'), 'a1\n');
  assert.equal(read(s2, 'kernel.h'), edit(edit(TEN, 2, 'by-s1'), 9, 'by-s2'));
  assert.deepEqual(s2.status().modified, ['kernel.h'], '我的改动仍是未提交状态');
  const again = s2.sync();
  assert.deepEqual([again.updated, again.merged, again.conflicts], [[], [], []], '再同步一次什么都不发生');

  const mine = edit(TEN, 2, 'by-s3');
  write(s3, 'kernel.h', mine);
  const c = s3.sync({ files: ['kernel.h'] });
  assert.equal(c.conflicts.length, 1);
  assert.match(read(s3, 'kernel.h'), /^<<<<<<< s3$/m);
  assert.equal(read(s3, 'a.h'), 'a0\n', '只同步了指定的文件');
  s3.restore({ file: 'kernel.h', version: 'mine' });
  assert.equal(read(s3, 'kernel.h'), mine);
});

test('不变量 4：两个提交同时发生，两边的改动都在主线上', () => {
  const { repo } = basic();
  const s1 = open(repo);
  const s2 = open(repo);
  write(s1, 'kernel.h', edit(TEN, 2, 'by-s1'));
  write(s1, 'a.h', 'a1\n');
  write(s2, 'kernel.h', edit(TEN, 9, 'by-s2'));
  write(s2, 'b.h', 'b1\n');
  let fired = false;
  repo._beforeCas = () => {
    if (fired) return;
    fired = true; // s2 抢在 s1 移动主线指针之前提交
    assert.equal(s2.commit({ message: 's2 抢先' }).kind, 'landed');
  };
  const r = s1.commit({ message: 's1' });
  repo._beforeCas = null;
  assert.equal(r.kind, 'landed');
  assert.equal(ver(repo), 3);
  assert.equal(mainFile(repo, 'kernel.h'), edit(edit(TEN, 2, 'by-s1'), 9, 'by-s2'));
  assert.equal(mainFile(repo, 'a.h'), 'a1\n');
  assert.equal(mainFile(repo, 'b.h'), 'b1\n');
  assert.equal(read(s1, 'kernel.h'), edit(edit(TEN, 2, 'by-s1'), 9, 'by-s2'));
});

test('不变量 5：提交成功但状态没存下来，重做一次结果相同', () => {
  const { repo } = basic();
  const s1 = open(repo);
  const stateFile = repo.wsFile('s1');
  const before = fs.readFileSync(stateFile);
  write(s1, 'a.h', 'a1\n');
  assert.equal(s1.commit({ message: '改 a' }).version, 2);
  fs.writeFileSync(stateFile, before); // 假装进程在保存状态之前断了
  const again = repo.loadWorkspace('s1');
  const r = again.commit({ message: '改 a' });
  assert.equal(r.kind, 'landed');
  assert.equal(r.noop, true);
  assert.equal(ver(repo), 2, '没有多出一个提交');
  assert.deepEqual(again.status().modified, []);
  assert.equal(again.commit({ message: '没有改动' }).kind, 'nothing');
});

test('有主 session：子 session 的提交先排着，主 session 挑着合；不变量 6', () => {
  const { repo } = basic();
  const main = open(repo, undefined, 'main');
  assert.equal(main.name, 'main');
  const s1 = open(repo);
  const s2 = open(repo);
  write(s1, 'kernel.h', edit(TEN, 2, 'by-s1'));
  const q1 = s1.commit({ message: '4 路展开' });
  assert.equal(q1.kind, 'queued');
  assert.equal(ver(repo), 1, '排着的提交不动主线');
  assert.equal(mainFile(repo, 'kernel.h'), TEN);
  const st1 = s1.status();
  assert.deepEqual(st1.modified, []);
  assert.deepEqual(st1.queued.map((q) => q.rel), ['kernel.h']);

  write(s2, 'kernel.h', edit(TEN, 9, 'by-s2'));
  write(s2, 'b.h', 'b-s2\n');
  s2.commit({ message: '加预取' });
  const pend = main.status().pending;
  assert.deepEqual(pend.map((p) => `${p.ws}:${p.rel}`).sort(), ['s1:kernel.h', 's2:b.h', 's2:kernel.h']);

  // 只合 s1
  const m1 = main.merge({ from: 's1' });
  assert.equal(m1.merged.length, 1);
  assert.equal(mainFile(repo, 'kernel.h'), edit(TEN, 2, 'by-s1'));
  assert.equal(main.status().pending.length, 2);
  // 再合剩下的
  const m2 = main.merge();
  assert.equal(m2.merged.length, 1);
  assert.equal(m2.conflicts.length, 0);
  const both = edit(edit(TEN, 2, 'by-s1'), 9, 'by-s2');
  assert.equal(mainFile(repo, 'kernel.h'), both);
  assert.equal(mainFile(repo, 'b.h'), 'b-s2\n');
  assert.equal(main.status().pending.length, 0);
  assert.equal(read(main, 'kernel.h'), both, '主 session 自己的工作副本跟上主线');
  assert.deepEqual(main.merge().merged, [], '同一个提交不会被合第二次');

  // 子 session 同步：自己的改动已经在主线里，不会再和自己冲突
  const y1 = s1.sync();
  assert.deepEqual(y1.conflicts, []);
  assert.equal(read(s1, 'kernel.h'), both);
  assert.equal(read(s1, 'b.h'), 'b-s2\n');
  assert.deepEqual(s1.status().modified, []);
  const y2 = s2.sync();
  assert.deepEqual(y2.conflicts, []);
  assert.equal(read(s2, 'kernel.h'), both);
  assert.deepEqual(s2.status().queued, []);
});

test('有主 session：自动合不了时，由主 session 在自己的工作副本里解决', () => {
  const { repo } = basic();
  const main = open(repo, undefined, 'main');
  const s1 = open(repo);
  const s2 = open(repo);
  write(s1, 'kernel.h', edit(TEN, 2, 'AAA'));
  s1.commit({ message: 's1' });
  write(s2, 'kernel.h', edit(TEN, 2, 'BBB'));
  s2.commit({ message: 's2' });
  const m = main.merge();
  assert.equal(m.merged.length, 1);
  assert.equal(m.conflicts.length, 1);
  assert.equal(m.conflicts[0].ws, 's2');
  assert.match(read(main, 'kernel.h'), /^<<<<<<< s2$/m);
  assert.deepEqual(main.status().taking.map((t) => [t.rel, t.ws, t.markers]), [['kernel.h', 's2', true]]);
  assert.equal(main.status().pending.length, 1, '没解决之前仍然排着');
  const resolved = edit(TEN, 2, 'AAA+BBB');
  write(main, 'kernel.h', resolved);
  assert.equal(main.commit({ message: '合并 s2，手工解决' }).kind, 'landed');
  assert.equal(mainFile(repo, 'kernel.h'), resolved);
  assert.equal(main.status().pending.length, 0);
  const y = s2.sync();
  assert.deepEqual(y.conflicts, []);
  assert.equal(read(s2, 'kernel.h'), resolved);
});

test('有主 session：直接拿另一个 session 还没合的版本', () => {
  const { repo } = basic();
  open(repo, undefined, 'main');
  const s1 = open(repo);
  const s2 = open(repo);
  write(s1, 'kernel.h', edit(TEN, 2, 'by-s1'));
  s1.commit({ message: 's1' });
  write(s2, 'kernel.h', edit(TEN, 9, 'by-s2'));
  const r = s2.sync({ from: 's1' });
  assert.deepEqual(r.merged, ['kernel.h']);
  assert.equal(read(s2, 'kernel.h'), edit(edit(TEN, 2, 'by-s1'), 9, 'by-s2'));
  assert.throws(() => s1.merge(), MgError, '子 session 不能 merge');
});

test('共用文件：全项目一份，提交只给它自己记一个版本', () => {
  const { root, repo } = project(
    { 'src/k.h': 'k0\n', 'NOTES.md': 'n0\n', 'junk/big.log': 'x' },
    { units: { default: { prefix: 'src', include: ['**'], workdir: 'work' } }, shared: ['NOTES.md'] },
  );
  assert.equal(mainFile(repo, 'src/k.h'), 'k0\n');
  assert.equal(mainFile(repo, 'junk/big.log'), null, '规则之外的文件不进版本');
  const s1 = open(repo);
  assert.equal(read(s1, 'k.h'), 'k0\n');
  fs.writeFileSync(path.join(root, 'NOTES.md'), 'n1\n');
  write(s1, 'k.h', 'k1\n');
  assert.deepEqual(s1.status().sharedChanged, ['NOTES.md']);
  const r = s1.commit({ message: '记笔记', files: ['NOTES.md'] });
  assert.equal(r.kind, 'landed');
  assert.equal(mainFile(repo, 'NOTES.md'), 'n1\n');
  assert.equal(mainFile(repo, 'src/k.h'), 'k0\n', '没列出的源码不进');
  assert.deepEqual(s1.status().sharedChanged, []);
  // 绝对路径也认
  assert.equal(s1.commit({ message: '改 k', files: [s1.abs('k.h')] }).kind, 'landed');
  assert.equal(mainFile(repo, 'src/k.h'), 'k1\n');
});

test('CRLF 文件：自动合并之后仍然是 CRLF', () => {
  const crlf = TEN.replace(/\n/g, '\r\n');
  const { repo } = project({ 'k.h': crlf });
  const s1 = open(repo);
  const s2 = open(repo);
  write(s1, 'k.h', crlf.replace('line2\r\n', 'by-s1\r\n'));
  s1.commit({ message: 's1' });
  write(s2, 'k.h', crlf.replace('line9\r\n', 'by-s2\r\n'));
  assert.equal(s2.commit({ message: 's2' }).files[0].how, 'merged');
  const merged = mainFile(repo, 'k.h');
  assert.equal(merged, crlf.replace('line2\r\n', 'by-s1\r\n').replace('line9\r\n', 'by-s2\r\n'));
  assert.equal(merged.replace(/\r\n/g, '').includes('\n'), false, '没有混进单独的 LF');
});

test('新增和删除文件；log、diff、restore', () => {
  const { repo } = basic();
  const s1 = open(repo);
  const s2 = open(repo);
  write(s1, 'sub/new.h', 'new\n');
  fs.unlinkSync(s1.abs('a.h'));
  assert.deepEqual(s1.status().untracked, ['sub/new.h']);
  assert.deepEqual(s1.status().modified, ['a.h']);
  // 不写文件时只提交已纳入版本的文件（删除也算），新文件报出来、不提交，像 git commit -a
  const r0 = s1.commit({ message: '删 a' });
  assert.equal(r0.kind, 'landed');
  assert.deepEqual(r0.untracked, ['sub/new.h']);
  assert.equal(mainFile(repo, 'a.h'), null);
  assert.equal(mainFile(repo, 'sub/new.h'), null);
  // 写明目录就把目录下的新文件也提交，像 git add 目录
  const r = s1.commit({ message: '加 new', files: ['sub'] });
  assert.equal(r.kind, 'landed');
  assert.equal(mainFile(repo, 'sub/new.h'), 'new\n');
  assert.deepEqual(s1.status().untracked, []);
  const y = s2.sync();
  assert.deepEqual(y.updated, ['a.h', 'sub/new.h']);
  assert.equal(read(s2, 'sub/new.h'), 'new\n');
  assert.equal(fs.existsSync(s2.abs('a.h')), false);

  const log = s2.log({ file: 'sub/new.h' });
  assert.equal(log.entries.length, 1);
  assert.equal(log.entries[0].version, 3);
  assert.equal(log.entries[0].author, 's1');

  write(s2, 'kernel.h', edit(TEN, 3, 'changed'));
  const d = s2.diff({ file: 'kernel.h' });
  assert.match(d.text, /^-line3$/m);
  assert.match(d.text, /^\+changed$/m);
  s2.restore({ file: 'kernel.h' });
  assert.equal(read(s2, 'kernel.h'), TEN);
  write(s2, 'kernel.h', 'whatever\n');
  s2.restore({ file: 'kernel.h', version: 'v1' });
  assert.equal(read(s2, 'kernel.h'), TEN);
});
