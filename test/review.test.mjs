// 代码审查时找到的问题，每个一个测试。开头写明当时会发生什么。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Repo } from '../lib/core.mjs';
import { Git } from '../lib/git.mjs';
import { setup } from '../lib/setup.mjs';
import { TEN, edit, project, open, read, write, exists, mainFile, tmpRoot, writeTree } from '../test-support/helpers.mjs';

const basic = () => project({ 'kernel.h': TEN, 'a.h': 'a0\n', 'b.h': 'b0\n' });
const pendingOf = (repo, ws) => repo.pendingList({ ws }).map((p) => p.rel);

test('同样的内容再交一次不会被当成早就合过：合进去以后主线又改回去了', () => {
  // 以前「已合并」只按 session、文件、内容认：s1 再交一样的内容，返回「已排队」，主 session 却看不到，s1 下次同步还被改回去
  const { repo } = basic();
  const main = open(repo, undefined, 'main');
  const s1 = open(repo);
  write(s1, 'a.h', 'a2\n');
  s1.commit({ message: '改成 2' });
  main.merge();
  write(main, 'a.h', 'a0\n');
  main.commit({ message: '主线改回去' });
  s1.sync();
  assert.equal(read(s1, 'a.h'), 'a0\n');
  write(s1, 'a.h', 'a2\n');
  assert.equal(s1.commit({ message: '还是要 2' }).kind, 'queued');
  assert.deepEqual(pendingOf(repo, 's1'), ['a.h']);
  s1.sync();
  assert.equal(read(s1, 'a.h'), 'a2\n', '同步不会把它改回去');
  main.merge();
  assert.equal(mainFile(repo, 'a.h'), 'a2\n');
});

test('被放弃过的内容以后还能再排上', () => {
  const { repo } = basic();
  const main = open(repo, undefined, 'main');
  const s1 = open(repo);
  write(s1, 'a.h', 'a2\n');
  s1.commit({ message: '第一次' });
  main.merge({ from: 's1', drop: true });
  assert.deepEqual(s1.status().modified, ['a.h']);
  assert.equal(s1.commit({ message: '想了想还是要' }).kind, 'queued');
  assert.deepEqual(pendingOf(repo, 's1'), ['a.h']);
  main.merge();
  assert.equal(mainFile(repo, 'a.h'), 'a2\n');
});

test('sync 写 from 拿来以后又恢复成别的版本，就不再算合过那个 session', () => {
  // 以前带 version 的 restore 不清记录，之后 commit 会把 s1 记成合过了，主线里却没有它的内容
  const { repo } = basic();
  const main = open(repo, undefined, 'main');
  const s1 = open(repo);
  write(s1, 'kernel.h', edit(TEN, 2, 'by-s1'));
  s1.commit({ message: 's1' });
  main.sync({ from: 's1' });
  main.restore({ file: 'kernel.h', version: 'main' });
  write(main, 'kernel.h', edit(TEN, 9, 'by-main'));
  main.commit({ message: '主 session 自己的' });
  assert.deepEqual(pendingOf(repo, 's1'), ['kernel.h'], 's1 还排着');
  main.merge({ from: 's1' });
  assert.equal(mainFile(repo, 'kernel.h'), edit(edit(TEN, 2, 'by-s1'), 9, 'by-main'));
});

test('sync 写 from 时我删了这个文件：目录不动，不算拿来了，提示里不说「恢复成主线的版本」', () => {
  const { repo } = basic();
  const main = open(repo, undefined, 'main');
  const s1 = open(repo);
  write(s1, 'a.h', 'a-s1\n');
  s1.commit({ message: 's1' });
  fs.unlinkSync(main.abs('a.h'));
  const r = main.sync({ from: 's1' });
  assert.equal(r.conflicts[0].reason, 'deleted-here');
  assert.equal(exists(main, 'a.h'), false);
  assert.equal(r.adopted, undefined);
  assert.deepEqual(main.status().taking, []);
  main.commit({ message: '删 a' });
  assert.deepEqual(pendingOf(repo, 's1'), ['a.h'], 's1 的提交没有被记成合过');
});

test('存档不能叫 v2，也不能和工作副本同名', () => {
  // 以前存档可以叫 v2，restore(version="v2") 拿到的是主线 v2，存档里有、主线里没有的文件被删掉
  const { repo } = basic();
  const s1 = open(repo);
  open(repo);
  assert.throws(() => s1.commit({ save: 'v2' }), /v 加数字/);
  assert.throws(() => s1.commit({ save: 's2' }), /是一个工作副本的名字/);
});

test('按 session 名恢复：只动它提交过的文件，别的文件不会被删', () => {
  // 以前 restore(version="s1") 会把 s1 没碰过的文件全删掉
  const { repo } = basic();
  open(repo, undefined, 'main');
  const s1 = open(repo);
  const s2 = open(repo);
  write(s1, 'kernel.h', edit(TEN, 2, 'by-s1'));
  s1.commit({ message: 's1' });
  write(s2, 'a.h', 'a-s2\n');
  const r = s2.restore({ version: 's1' });
  assert.deepEqual(r.restored, ['kernel.h']);
  assert.equal(read(s2, 'kernel.h'), edit(TEN, 2, 'by-s1'));
  assert.equal(read(s2, 'a.h'), 'a-s2\n');
  assert.equal(read(s2, 'b.h'), 'b0\n');
  assert.throws(() => s2.restore({ file: 'b.h', version: 's1' }), /s1 里没有 b\.h：这个 session 没有提交过它/);
  assert.equal(read(s2, 'b.h'), 'b0\n');
});

test('mg drop 不加 --force 时只删归 multigit 管的文件', () => {
  // 以前整个目录都删，里面的编译产物、测试结果一起没了
  const { repo } = basic();
  const s1 = open(repo);
  write(s1, '__pycache__/ref.cpython-314.pyc', 'bytecode');
  const r = repo.dropWorkspace('s1');
  assert.match(r.dirLeft, /还有 1 个不归 multigit 管的文件/);
  assert.equal(exists(s1, 'kernel.h'), false);
  assert.equal(exists(s1, '__pycache__/ref.cpython-314.pyc'), true);
  const s2 = open(repo);
  assert.equal(repo.dropWorkspace('s2').dirLeft, null);
  assert.equal(fs.existsSync(s2.dir), false, '只有归它管的文件时整个目录都删掉');
});

test('拿来别人的改动后连着提交几次，主 session 合的时候那个 session 也算合过', () => {
  // 以前只看最新那次提交里的记录，s1 一直留在待合并里
  const { repo } = basic();
  const main = open(repo, undefined, 'main');
  const s1 = open(repo);
  const s2 = open(repo);
  write(s1, 'kernel.h', edit(TEN, 2, 'by-s1'));
  s1.commit({ message: 's1' });
  s2.sync({ from: 's1' });
  s2.commit({ message: '拿来 s1 的' });
  write(s2, 'kernel.h', edit(edit(TEN, 2, 'by-s1'), 9, 'by-s2'));
  s2.commit({ message: '再改一处' });
  main.merge({ from: 's2' });
  assert.deepEqual(main.status().pending, []);
  assert.equal(mainFile(repo, 'kernel.h'), edit(edit(TEN, 2, 'by-s1'), 9, 'by-s2'));
});

test('新建工作副本中途被打断，留下空的状态文件：能看到、能删、能用同一个名字重建', () => {
  const { repo } = basic();
  const f = repo.wsFile('s1');
  fs.writeFileSync(f, '');
  const old = new Date(Date.now() - 5 * 60000);
  fs.utimesSync(f, old, old);
  assert.throws(() => repo.loadWorkspace('s1'), /建到一半被打断了/);
  const again = repo.openWorkspace({ name: 's1' });
  assert.equal(again.created, true);
  assert.equal(read(again.ws, 'a.h'), 'a0\n');
  fs.writeFileSync(repo.wsFile('s7'), '');
  fs.utimesSync(repo.wsFile('s7'), old, old);
  repo.dropWorkspace('s7');
  assert.deepEqual(repo.workspaceNames(), ['s1']);
  // 刚建的空文件是别的进程正在建，不能动
  fs.writeFileSync(repo.wsFile('s8'), '');
  assert.throws(() => repo.loadWorkspace('s8'), /正在被另一个进程新建/);
});

test('没解决冲突又 sync 一次：冲突前的原文还是最早那份', () => {
  // 以前第二次冲突时把带冲突标记的内容记成了原文，restore(文件, "mine") 取回的是标记
  const { repo } = basic();
  const s1 = open(repo);
  const s2 = open(repo);
  const mine = edit(TEN, 2, 'BBB');
  write(s2, 'kernel.h', mine);
  write(s1, 'kernel.h', edit(TEN, 2, 'AAA'));
  s1.commit({ message: 'AAA' });
  assert.equal(s2.sync().conflicts.length, 1);
  write(s1, 'kernel.h', edit(TEN, 2, 'CCC'));
  s1.commit({ message: 'CCC' });
  assert.equal(s2.sync().conflicts.length, 1);
  s2.restore({ file: 'kernel.h', version: 'mine' });
  assert.equal(read(s2, 'kernel.h'), mine);
});

test('一次提交上千个文件', () => {
  // 以前所有路径都放在命令行上，Windows 上大约一千个文件就超长了
  const { repo } = basic();
  const s1 = open(repo);
  for (let i = 0; i < 1200; i++) write(s1, `generated/case_${String(i).padStart(4, '0')}_input.h`, `${i}\n`);
  const r = s1.commit({ message: '一大批', files: ['generated'] });
  assert.equal(r.kind, 'landed');
  assert.equal(r.files.length, 1200);
  assert.equal(mainFile(repo, 'generated/case_1199_input.h'), '1199\n');
});

test('旧版 git 没有 merge-file --object-id 时，用临时文件做三方合并，结果一样', () => {
  const saved = Git.objectIds;
  Git.objectIds = false;
  try {
    const { repo } = basic();
    const s1 = open(repo);
    const s2 = open(repo);
    write(s1, 'kernel.h', edit(TEN, 2, 'by-s1'));
    s1.commit({ message: 's1' });
    write(s2, 'kernel.h', edit(TEN, 9, 'by-s2'));
    assert.equal(s2.commit({ message: 's2' }).files[0].how, 'merged');
    assert.equal(mainFile(repo, 'kernel.h'), edit(edit(TEN, 2, 'by-s1'), 9, 'by-s2'));
  } finally {
    Git.objectIds = saved;
  }
});

test('mg setup 更新 .mcp.json 时留着用户自己加的 env', () => {
  const root = tmpRoot();
  writeTree(root, { 'a.h': 'a\n', '.mcp.json': JSON.stringify({ mcpServers: { multigit: { command: 'node', args: ['old/mcp.mjs'], env: { MG_ROOT: 'X' } }, other: { command: 'y' } } }) });
  const { repo } = Repo.init(root);
  setup(repo, { claude: true, agents: false });
  const cfg = JSON.parse(fs.readFileSync(path.join(root, '.mcp.json'), 'utf8'));
  assert.deepEqual(cfg.mcpServers.multigit.env, { MG_ROOT: 'X' });
  assert.match(cfg.mcpServers.multigit.args[0], /mcp\.mjs$/);
  assert.notEqual(cfg.mcpServers.multigit.args[0], 'old/mcp.mjs');
  assert.deepEqual(cfg.mcpServers.other, { command: 'y' });
});
