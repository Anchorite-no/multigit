// 边界情况：少见的文件名和内容、一边删一边改、多个单元、错误的输入等。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Repo, MgError } from '../lib/core.mjs';
import { fmtDiff, fmtRestore } from '../lib/format.mjs';
import { TEN, edit, project, tmpRoot, writeTree, open, read, write, exists, mainFile, mainBuf, ver } from '../test-support/helpers.mjs';

const basic = () => project({ 'kernel.h': TEN, 'a.h': 'a0\n', 'b.h': 'b0\n' });

test('文件名带空格、中文、方括号，以及很深的目录', () => {
  const odd = 'dir with space/核心 [v2] (a+b) #1.h';
  const deep = 'a/b/c/d/e/深层.h';
  const { repo } = project({ [odd]: TEN, [deep]: 'x\n' });
  const s1 = open(repo);
  const s2 = open(repo);
  assert.equal(read(s1, odd), TEN);
  write(s1, odd, edit(TEN, 2, 'by-s1'));
  write(s1, deep, 'y\n');
  assert.equal(s1.commit({ message: '改两个怪名字的文件' }).kind, 'landed');
  write(s2, odd, edit(TEN, 9, 'by-s2'));
  const st = s2.status();
  assert.deepEqual(st.behind.map((b) => b.rel).sort(), [deep, odd].sort());
  assert.equal(st.behind.find((b) => b.rel === odd).info.author, 's1');
  const r = s2.commit({ message: '同一个怪名字文件的另一行', files: [odd] });
  assert.equal(r.files[0].how, 'merged');
  assert.equal(mainFile(repo, odd), edit(edit(TEN, 2, 'by-s1'), 9, 'by-s2'));
  assert.equal(s2.log({ file: odd }).entries.length, 3, '按文件查历史时，方括号不能被当成通配符');
  assert.equal(s2.log({ file: deep }).entries.length, 2);
  s2.restore({ file: odd, version: 'v1' });
  assert.equal(read(s2, odd), TEN);

  // 文件名里的方括号不能当成通配符去匹配到别的文件
  const { repo: r2 } = project({ 'a[12].h': 'x\n', 'a1.h': 'y\n' });
  const t = open(r2);
  write(t, 'a1.h', 'y2\n');
  t.commit({ message: '只改 a1.h' });
  assert.equal(t.log({ file: 'a[12].h' }).entries.length, 1, '只有导入那一次');
  assert.equal(t.log({ file: 'a1.h' }).entries.length, 2);
});

test('提交说明里混进伪造的记录行，不会被当真', () => {
  const { repo } = basic();
  const main = open(repo, undefined, 'main');
  const s1 = open(repo);
  write(s1, 'a.h', 'a1\n');
  s1.commit({ message: '改 a' });
  const fake = `正常的说明\nMg-Version: 999\nMg-Landed: s1\ta.h\t${s1.state.committed['a.h'].blob}\t-\nMg-Workspace: 别人\n最后一行`;
  write(main, 'b.h', 'b1\n');
  const r = main.commit({ message: fake });
  assert.equal(r.version, 2);
  const e = main.log({ file: 'b.h' }).entries[0];
  assert.equal(e.version, 2);
  assert.equal(e.author, 'main');
  assert.equal(e.subject, '正常的说明');
  assert.equal(main.status().pending.length, 1, 's1 的提交仍然排着，没有被伪造的记录抹掉');
  assert.equal(mainFile(repo, 'a.h'), 'a0\n');
});

test('二进制文件：不做合并，冲突时二选一', () => {
  const bin = (n) => Buffer.from([0, 1, 2, n, 0, 255]);
  const { repo } = project({ 'data.bin': bin(1) });
  const s1 = open(repo);
  const s2 = open(repo);
  fs.writeFileSync(s1.abs('data.bin'), bin(2));
  s1.commit({ message: 's1' });
  fs.writeFileSync(s2.abs('data.bin'), bin(3));
  const r = s2.commit({ message: 's2' });
  assert.equal(r.kind, 'conflict');
  assert.equal(r.files[0].reason, 'binary');
  assert.ok(fs.readFileSync(s2.abs('data.bin')).equals(bin(3)), '我的内容原样保留');
  assert.ok(mainBuf(repo, 'data.bin').equals(bin(2)));
  assert.equal(s2.commit({ message: '用我的' }).kind, 'landed');
  assert.ok(mainBuf(repo, 'data.bin').equals(bin(3)));
});

test('一边删除、一边修改', () => {
  // 主线上删了，我改了
  let { repo } = basic();
  let s1 = open(repo);
  let s2 = open(repo);
  fs.unlinkSync(s1.abs('a.h'));
  s1.commit({ message: '删 a' });
  write(s2, 'a.h', 'a-s2\n');
  let r = s2.commit({ message: '改 a' });
  assert.equal(r.kind, 'conflict');
  assert.equal(r.files[0].reason, 'deleted-on-main');
  assert.equal(read(s2, 'a.h'), 'a-s2\n');
  assert.equal(mainFile(repo, 'a.h'), null);
  assert.equal(s2.commit({ message: '仍然要这个文件' }).kind, 'landed');
  assert.equal(mainFile(repo, 'a.h'), 'a-s2\n');

  // 我删了，主线上有人改了
  ({ repo } = basic());
  s1 = open(repo);
  s2 = open(repo);
  write(s1, 'a.h', 'a-s1\n');
  s1.commit({ message: '改 a' });
  fs.unlinkSync(s2.abs('a.h'));
  r = s2.commit({ message: '删 a' });
  assert.equal(r.kind, 'conflict');
  assert.equal(r.files[0].reason, 'deleted-here');
  assert.equal(read(s2, 'a.h'), 'a-s1\n', '恢复成主线的版本，别人的改动没有被悄悄删掉');
  assert.equal(mainFile(repo, 'a.h'), 'a-s1\n');
  fs.unlinkSync(s2.abs('a.h'));
  assert.equal(s2.commit({ message: '确认删除' }).kind, 'landed');
  assert.equal(mainFile(repo, 'a.h'), null);
});

test('两边各自新增了同名文件', () => {
  const { repo } = basic();
  const s1 = open(repo);
  const s2 = open(repo);
  const s3 = open(repo);
  write(s1, 'new.h', 'same\n');
  s1.commit({ message: 's1 新增', files: ['new.h'] });
  write(s2, 'new.h', 'same\n');
  const same = s2.commit({ message: 's2 新增一样的', files: ['new.h'] });
  assert.equal(same.kind, 'landed');
  assert.equal(same.noop, true);
  assert.equal(ver(repo), 2);
  write(s3, 'new.h', 'different\n');
  const diff = s3.commit({ message: 's3 新增不一样的', files: ['new.h'] });
  assert.equal(diff.kind, 'conflict');
  assert.match(read(s3, 'new.h'), /^<<<<<<< s3$/m);
  assert.equal(mainFile(repo, 'new.h'), 'same\n');
});

test('空文件，以及结尾没有换行的文件', () => {
  const noEol = TEN.slice(0, -1);
  const { repo } = project({ 'empty.h': '', 'noeol.h': noEol });
  const s1 = open(repo);
  const s2 = open(repo);
  assert.equal(read(s1, 'empty.h'), '');
  write(s1, 'empty.h', 'now has content\n');
  write(s1, 'noeol.h', noEol.replace('line2\n', 'by-s1\n'));
  s1.commit({ message: 's1' });
  write(s2, 'noeol.h', noEol.replace('line9\n', 'by-s2\n'));
  const r = s2.commit({ message: 's2' });
  assert.equal(r.files[0].how, 'merged');
  const merged = mainFile(repo, 'noeol.h');
  assert.equal(merged, noEol.replace('line2\n', 'by-s1\n').replace('line9\n', 'by-s2\n'));
  assert.equal(merged.endsWith('\n'), false, '结尾仍然没有换行');
  write(s2, 'empty.h', '');
  s2.sync();
  assert.equal(read(s2, 'empty.h'), 'now has content\n');
});

test('只追加的文件可以设成「两边新增的都保留」', () => {
  const head = '#pragma once\n';
  const { repo } = project({ 'includes.h': head, 'other.h': head }, { union: ['includes.h'] });
  const s1 = open(repo);
  const s2 = open(repo);
  for (const f of ['includes.h', 'other.h']) {
    write(s1, f, `${head}#include "path_a.h"\n`);
    write(s2, f, `${head}#include "path_b.h"\n`);
  }
  s1.commit({ message: 'a' });
  assert.equal(s2.commit({ message: 'b', files: ['includes.h'] }).kind, 'landed');
  const merged = mainFile(repo, 'includes.h');
  assert.match(merged, /path_a\.h/);
  assert.match(merged, /path_b\.h/);
  assert.equal(s2.commit({ message: 'b', files: ['other.h'] }).kind, 'conflict', '没设的文件照常报冲突');
});

test('多个单元：各有各的目录，互不影响', () => {
  const root = tmpRoot();
  writeTree(root, {
    'det/op_kernel/det.cpp': 'det\n',
    'det/evidence/huge.log': 'x',
    'solve/solution/op_kernel/solve.cpp': 'solve\n',
    'solve/solution/op_kernel/tiny.h': 'tiny\n',
  });
  const { repo } = Repo.init(root, {
    units: {
      det: { prefix: 'det', include: ['op_kernel/*', 'op_host/*'], workdir: 'det/work' },
      solve: { prefix: 'solve/solution', include: ['op_kernel/*', 'op_host/*'], workdir: 'solve/work' },
    },
  });
  assert.equal(mainFile(repo, 'det/evidence/huge.log'), null);
  assert.throws(() => repo.openWorkspace({}), /多个单元/);
  const d = repo.openWorkspace({ cwd: path.join(root, 'det') }).ws; // 按所在目录认出单元
  const s = open(repo, undefined, undefined, 'solve');
  assert.equal(d.dir, path.join(root, 'det', 'work', 's1'));
  assert.equal(s.dir, path.join(root, 'solve', 'work', 's2'));
  assert.deepEqual(fs.readdirSync(path.join(s.dir, 'op_kernel')).sort(), ['solve.cpp', 'tiny.h']);
  write(d, 'op_kernel/det.cpp', 'det2\n');
  write(s, 'op_kernel/solve.cpp', 'solve2\n');
  d.commit({ message: 'det' });
  s.commit({ message: 'solve' });
  assert.equal(mainFile(repo, 'det/op_kernel/det.cpp'), 'det2\n');
  assert.equal(mainFile(repo, 'solve/solution/op_kernel/solve.cpp'), 'solve2\n');
  assert.deepEqual(d.status().behind, [], '别的单元的提交和我无关');
  assert.deepEqual(d.sync().updated, []);
});

test('初始化时从别的目录导入源码，主线里用另一个路径名', () => {
  const root = tmpRoot();
  writeTree(root, {
    'candidates/compact-grid/integrated/kernel.asc': 'kernel v0\n',
    'candidates/other/kernel.asc': 'unrelated\n',
    'solution/main.asc': 'protected\n',
    'NOTES.md': 'n\n',
    'notes/current.md': 'c\n',
    'notes/optimization/a.md': 'a\n',
  });
  const { repo, files } = Repo.init(root, {
    units: { default: { prefix: 'src', from: 'candidates/compact-grid/integrated', include: ['*.asc', '*.h'], workdir: 'work' } },
    shared: ['NOTES.md', 'notes/**'],
  });
  assert.equal(files, 4);
  assert.equal(mainFile(repo, 'src/kernel.asc'), 'kernel v0\n');
  assert.equal(mainFile(repo, 'notes/optimization/a.md'), 'a\n');
  assert.equal(mainFile(repo, 'candidates/other/kernel.asc'), null);
  assert.equal(fs.existsSync(path.join(root, 'src')), false, '磁盘上不需要真的有这个目录');
  const s1 = open(repo);
  assert.deepEqual(fs.readdirSync(s1.dir), ['kernel.asc']);
  write(s1, 'kernel.asc', 'kernel v1\n');
  write(s1, 'path_small.h', 'split out\n');
  assert.equal(s1.commit({ message: '改 kernel，拆出一个头文件', files: ['kernel.asc', 'path_small.h'] }).kind, 'landed');
  assert.equal(mainFile(repo, 'src/kernel.asc'), 'kernel v1\n');
  assert.equal(mainFile(repo, 'src/path_small.h'), 'split out\n');
  assert.equal(fs.readFileSync(path.join(root, 'candidates/compact-grid/integrated/kernel.asc'), 'utf8'), 'kernel v0\n', '导入来源不会被改动');
  assert.throws(() => Repo.init(tmpRoot(), { units: { default: { prefix: 'src', from: 'no/such/dir', include: ['*'], workdir: 'work' } } }), /不存在/);
});

test('目录已经被占用时：写明的名字报错，名字不会被白白占掉；自动取名跳过它', () => {
  const { root, repo } = basic();
  writeTree(root, { 'work/s1/stray.txt': 'someone put this here\n' });
  assert.throws(() => repo.openWorkspace({ name: 's1' }), /不是空的/);
  assert.deepEqual(repo.workspaceNames(), []);
  // 以前自动取名每次都撞在 s1 上，之后所有新 session 都建不起来
  assert.equal(open(repo).name, 's2');
  assert.equal(fs.readFileSync(path.join(root, 'work', 's1', 'stray.txt'), 'utf8'), 'someone put this here\n');
  fs.rmSync(path.join(root, 'work', 's1'), { recursive: true });
  assert.equal(open(repo).name, 's1');
});

test('版本号的记录丢了也能按版本取回文件', () => {
  const { repo } = basic();
  const s1 = open(repo);
  write(s1, 'a.h', 'a1\n');
  s1.commit({ message: 'v2' });
  write(s1, 'a.h', 'a2\n');
  s1.commit({ message: 'v3' });
  repo.git.raw(['update-ref', '-d', 'refs/mg/v/2']);
  s1.restore({ file: 'a.h', version: 'v2' });
  assert.equal(read(s1, 'a.h'), 'a1\n');
  assert.throws(() => s1.restore({ file: 'a.h', version: 'v99' }), /没有 v99/);
});

test('主 session 自己有没提交的改动时合并别人的提交', () => {
  // 不冲突：自己的改动保留
  let { repo } = basic();
  let main = open(repo, undefined, 'main');
  let s1 = open(repo);
  write(main, 'kernel.h', edit(TEN, 5, 'main-wip'));
  write(s1, 'kernel.h', edit(TEN, 2, 'by-s1'));
  s1.commit({ message: 's1' });
  let r = main.merge();
  assert.equal(r.merged.length, 1);
  assert.equal(mainFile(repo, 'kernel.h'), edit(TEN, 2, 'by-s1'));
  assert.equal(read(main, 'kernel.h'), edit(edit(TEN, 2, 'by-s1'), 5, 'main-wip'));
  assert.deepEqual(main.status().modified, ['kernel.h']);

  // 冲突：合并照常完成，同时明确告诉主 session 它自己的改动撞上了
  ({ repo } = basic());
  main = open(repo, undefined, 'main');
  s1 = open(repo);
  const wip = edit(TEN, 2, 'main-wip');
  write(main, 'kernel.h', wip);
  write(s1, 'kernel.h', edit(TEN, 2, 'by-s1'));
  s1.commit({ message: 's1' });
  r = main.merge();
  assert.equal(r.merged.length, 1, '别人的提交照常合进主线');
  assert.equal(mainFile(repo, 'kernel.h'), edit(TEN, 2, 'by-s1'));
  assert.equal(r.follow.conflicts.length, 1, '要报告：我没提交的改动和刚合进来的内容冲突');
  assert.match(read(main, 'kernel.h'), /^<<<<<<< main$/m);
  main.restore({ file: 'kernel.h', version: 'mine' });
  assert.equal(read(main, 'kernel.h'), wip);
});

test('子 session 对同一个文件连提交两次，主 session 只看到最新的那次', () => {
  const { repo } = basic();
  const main = open(repo, undefined, 'main');
  const s1 = open(repo);
  write(s1, 'a.h', 'first\n');
  s1.commit({ message: '第一次' });
  write(s1, 'a.h', 'second\n');
  s1.commit({ message: '第二次' });
  const pend = main.status().pending;
  assert.equal(pend.length, 1);
  assert.equal(pend[0].subject, '第二次');
  main.merge();
  assert.equal(mainFile(repo, 'a.h'), 'second\n');
  assert.deepEqual(s1.status().queued, []);
});

test('主 session 放弃一次手工合并：那个提交仍然排着', () => {
  const { repo } = basic();
  const main = open(repo, undefined, 'main');
  const s1 = open(repo);
  const s2 = open(repo);
  write(s1, 'kernel.h', edit(TEN, 2, 'AAA'));
  s1.commit({ message: 's1' });
  write(s2, 'kernel.h', edit(TEN, 2, 'BBB'));
  s2.commit({ message: 's2' });
  main.merge();
  assert.deepEqual(main.status().taking.map((t) => t.rel), ['kernel.h']);
  main.restore({ file: 'kernel.h' });
  const st = main.status();
  assert.deepEqual([st.taking, st.modified, st.conflicted], [[], [], []]);
  assert.equal(read(main, 'kernel.h'), edit(TEN, 2, 'AAA'), '回到主线的内容');
  assert.equal(st.pending.length, 1);
  assert.equal(st.pending[0].ws, 's2');
});

test('中途才有主 session：之前没提交的改动从此改为排队', () => {
  const { repo } = basic();
  const s1 = open(repo);
  write(s1, 'a.h', 'a1\n');
  assert.equal(s1.commit({ message: '还没有主 session' }).kind, 'landed');
  write(s1, 'a.h', 'a2\n');
  const main = open(repo, undefined, 'main');
  assert.equal(s1.commit({ message: '现在有了' }).kind, 'queued');
  assert.equal(mainFile(repo, 'a.h'), 'a1\n');
  main.merge();
  assert.equal(mainFile(repo, 'a.h'), 'a2\n');
});

test('有主 session 时子 session 删除文件：不排队，并且说清楚', () => {
  const { repo } = basic();
  open(repo, undefined, 'main');
  const s1 = open(repo);
  fs.unlinkSync(s1.abs('a.h'));
  const r = s1.commit({ message: '删 a' });
  assert.equal(r.kind, 'nothing');
  assert.deepEqual(r.skippedDeletes, ['a.h']);
  assert.equal(mainFile(repo, 'a.h'), 'a0\n');
});

test('子 session 的提交被合并之后，status 不再说它有改动', () => {
  const { repo } = basic();
  const main = open(repo, undefined, 'main');
  const s1 = open(repo);
  const s2 = open(repo);
  write(s1, 'kernel.h', edit(TEN, 2, 'by-s1'));
  s1.commit({ message: 's1' });
  write(s2, 'kernel.h', edit(TEN, 9, 'by-s2'));
  s2.commit({ message: 's2' });
  main.merge();
  const st = s1.status();
  assert.deepEqual(st.modified, []);
  assert.deepEqual(st.queued, []);
  assert.equal(st.behind.length, 1);
  assert.equal(st.behind[0].needMerge, false, '只是主线多了别人的改动，同步一下就行');
});

test('没给文件名的 restore 恢复改过和删掉的文件，新文件留着（和 git restore 一样）', () => {
  const { repo } = basic();
  const s1 = open(repo);
  write(s1, 'kernel.h', 'changed\n');
  write(s1, 'extra.h', 'new\n');
  fs.unlinkSync(s1.abs('a.h'));
  const r = s1.restore();
  assert.deepEqual(r.restored.sort(), ['a.h', 'kernel.h']);
  assert.equal(read(s1, 'kernel.h'), TEN);
  assert.equal(read(s1, 'a.h'), 'a0\n');
  assert.equal(read(s1, 'extra.h'), 'new\n');
  const st = s1.status();
  assert.deepEqual([st.modified, st.untracked], [[], ['extra.h']]);
  // 写明新文件的名字时照样能把它恢复成「不存在」
  s1.restore({ file: 'extra.h' });
  assert.equal(exists(s1, 'extra.h'), false);
});

test('错误的输入：说清楚错在哪，不留下半截状态', () => {
  const { root, repo } = basic();
  const s1 = open(repo);
  write(s1, 'a.h', 'a1\n');
  assert.throws(() => s1.commit({ message: '   ' }), /需要一句说明/);
  // commit 里认不出的文件不提交、不连累别的文件，报出来
  const outside = path.join(path.dirname(root), 'outside-the-project.txt');
  const bad = s1.commit({ message: 'x', files: [path.join(root, 'nowhere.txt'), outside] });
  assert.equal(bad.kind, 'nothing');
  assert.deepEqual(bad.invalid, [path.join(root, 'nowhere.txt'), outside]);
  assert.throws(() => s1.diff({ file: 'a.h', from: 'no-such-version' }), /看不懂版本/);
  assert.throws(() => s1.sync({ from: 'nobody' }), /没有排着的提交/);
  assert.throws(() => repo.openWorkspace({ name: 'bad name!' }), /名字只能用/);
  assert.throws(() => repo.loadWorkspace('ghost'), /没有名为 ghost/);
  assert.equal(ver(repo), 1);
  assert.deepEqual(s1.status().modified, ['a.h'], '改动还在，什么都没被动过');
  assert.equal(s1.commit({ message: 'x', files: ['b.h'] }).kind, 'nothing');
});

test('项目里有大量无关文件时，只进入规则指到的目录', () => {
  const root = tmpRoot();
  const files = { 'det/op_kernel/det.cpp': 'det\n', 'det/NOTES.md': 'n\n' };
  for (let d = 0; d < 40; d++) for (let f = 0; f < 25; f++) files[`det/evidence/run${d}/out${f}.log`] = 'x';
  writeTree(root, files);
  const real = fs.readdirSync;
  let calls = 0;
  fs.readdirSync = (...a) => { calls++; return real(...a); };
  try {
    const { repo, files: imported } = Repo.init(root, {
      units: { det: { prefix: 'det', include: ['op_kernel/*', 'op_host/*'], workdir: 'det/work' } },
      shared: ['det/NOTES.md', '*/AGENTS.md'],
    });
    assert.equal(imported, 2);
    const s1 = open(repo);
    s1.status();
    write(s1, 'op_kernel/det.cpp', 'det2\n');
    s1.commit({ message: 'x' });
    s1.sync();
  } finally {
    fs.readdirSync = real;
  }
  assert.ok(calls < 40, `一共只列了 ${calls} 次目录，没有钻进那四十个无关的目录`);
});

test('共用文件也能看改动、能恢复：没提交的改动、历史版本、误删的文件', () => {
  const { root, repo } = project(
    { 'src/k.h': 'k0\n', 'notes/a.md': 'a1\n', 'notes/b.md': 'b1\n' },
    { units: { default: { prefix: 'src', include: ['**'], workdir: 'work' } }, shared: ['notes/**'] },
  );
  const s1 = open(repo);
  const a = path.join(root, 'notes', 'a.md');
  fs.writeFileSync(a, 'a2\n');
  assert.equal(s1.commit({ message: '改笔记', files: ['notes/a.md'] }).version, 2);

  // 没提交的改动：默认和主线上的最新版本比
  fs.writeFileSync(a, 'a3 草稿\n');
  const d = s1.diff({ file: 'notes/a.md' });
  assert.equal(d.file, 'notes/a.md');
  assert.match(d.text, /^-a2$/m);
  assert.match(d.text, /^\+a3 草稿$/m);
  assert.match(fmtDiff(d), /^notes\/a\.md：主线上的版本 → 当前内容\n/);
  // 两个历史版本之间；绝对路径也认
  const h = s1.diff({ file: a, from: 'v1', to: 'main' });
  assert.match(h.text, /^-a1$/m);
  assert.match(h.text, /^\+a2$/m);
  assert.equal(s1.diff({ file: 'notes/b.md' }).text, '', '没动过的没有差别');

  // 恢复：丢掉没提交的改动，回到主线上的最新版本
  const r = s1.restore({ file: 'notes/a.md' });
  assert.equal(fs.readFileSync(a, 'utf8'), 'a2\n');
  assert.deepEqual(r.restored, ['notes/a.md']);
  assert.match(fmtRestore(r), /notes\/a\.md 是共用文件，全项目只有一份：它上面没提交的改动（不管是谁的）已经换掉了。$/);
  assert.deepEqual(s1.status().sharedChanged, []);

  // 恢复成历史版本：只动磁盘上的那一份，要成为新版本得再提交
  const old = s1.restore({ file: 'notes/a.md', version: 'v1' });
  assert.equal(fs.readFileSync(a, 'utf8'), 'a1\n');
  assert.match(fmtRestore(old), /^已恢复 1 个文件到 v1：notes\/a\.md\n.*要让它成为新版本就 commit 并写明文件名。$/);
  assert.equal(mainFile(repo, 'notes/a.md'), 'a2\n', '主线没有被动');
  assert.deepEqual(s1.status().sharedChanged, ['notes/a.md']);
  assert.equal(s1.commit({ message: '退回第一版', files: ['notes/a.md'] }).version, 3);
  assert.equal(mainFile(repo, 'notes/a.md'), 'a1\n');

  // 误删的文件找得回来
  fs.rmSync(path.join(root, 'notes', 'b.md'));
  assert.match(s1.diff({ file: 'notes/b.md' }).text, /^-b1$/m);
  s1.restore({ file: 'notes/b.md' });
  assert.equal(fs.readFileSync(path.join(root, 'notes', 'b.md'), 'utf8'), 'b1\n');

  // 不写文件名的 restore 不碰共用文件
  fs.writeFileSync(a, '别人正在写\n');
  write(s1, 'k.h', 'k1\n');
  assert.deepEqual(s1.restore({}).restored, ['k.h']);
  assert.equal(fs.readFileSync(a, 'utf8'), '别人正在写\n');

  // 那个版本里没有这个文件时不动手，更不会把文件删掉；共用文件的版本只有主线上的
  fs.writeFileSync(path.join(root, 'notes', 'new.md'), '还没提交过\n');
  assert.throws(() => s1.restore({ file: 'notes/new.md' }), /主线里没有 notes\/new\.md/);
  assert.equal(fs.readFileSync(path.join(root, 'notes', 'new.md'), 'utf8'), '还没提交过\n');
  assert.throws(() => s1.restore({ file: 'notes/a.md', version: 'v99' }), /主线上没有 v99/);
  assert.throws(() => s1.restore({ file: 'notes/a.md', version: 's1' }), /共用文件的版本只能写 main 或 v 加数字/);
  assert.throws(() => s1.diff({ file: 'notes/a.md', from: 'mine' }), /共用文件的版本只能写 main 或 v 加数字/);
  assert.equal(fs.readFileSync(a, 'utf8'), '别人正在写\n', '报错的时候什么都没动');
});

test('状态文件正被别的程序占着时，保存会多试几次；一直占着就说清楚', () => {
  // Windows 上目标文件正被别的进程读（或者被杀毒软件扫）的那一瞬间，改名会报 EPERM。
  // 实测三个进程不停地读时，不重试的写法六成会失败
  const { repo } = basic();
  const s1 = open(repo);
  write(s1, 'a.h', 'a1\n');
  const real = fs.renameSync;
  const busy = (code) => Object.assign(new Error(`${code}: operation not permitted, rename`), { code });
  let left = 3;
  let calls = 0;
  fs.renameSync = (...args) => { calls++; if (left-- > 0) throw busy(calls % 2 ? 'EPERM' : 'EBUSY'); return real(...args); };
  try {
    assert.equal(s1.commit({ message: '被占了三次' }).kind, 'landed');
  } finally {
    fs.renameSync = real;
  }
  assert.equal(calls, 4, '失败三次，第四次成了');
  assert.equal(repo.loadWorkspace('s1').status().modified.length, 0, '状态存下来了');

  // 一直占着：报一句看得懂的话，不留下临时文件；提交其实已经进了主线，重做一遍能对上
  write(s1, 'a.h', 'a2\n');
  fs.renameSync = () => { throw busy('EPERM'); };
  try {
    assert.throws(() => s1.commit({ message: '一直被占着' }), (e) => e instanceof MgError && /一直被别的程序占着（EPERM）/.test(e.message));
  } finally {
    fs.renameSync = real;
  }
  assert.deepEqual(fs.readdirSync(path.join(repo.dir, 'ws')).filter((n) => n.endsWith('.tmp')), []);
  assert.equal(mainFile(repo, 'a.h'), 'a2\n');
  const again = repo.loadWorkspace('s1');
  assert.deepEqual(again.status().modified, [], '下次 status 自己对上了');
  assert.equal(again.commit({ message: '重做一遍' }).kind, 'nothing');

  // 别的错误不重试，原样抛出来
  let n = 0;
  fs.renameSync = () => { n++; throw busy('ENOSPC'); };
  try {
    write(again, 'a.h', 'a3\n');
    assert.throws(() => again.commit({ message: '盘满了' }), (e) => !(e instanceof MgError) && e.code === 'ENOSPC');
  } finally {
    fs.renameSync = real;
  }
  assert.equal(n, 1);
});