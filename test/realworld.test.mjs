// 从真实项目里出过的问题还原出来的场景。每个测试开头写明当时发生了什么。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Repo, MgError } from '../lib/core.mjs';
import { TEN, edit, project, open, read, write, exists, mainFile, ver, tmpRoot, writeTree } from '../test-support/helpers.mjs';

const basic = () => project({ 'kernel.h': TEN, 'a.h': 'a0\n', 'b.h': 'b0\n' });

test('项目整个搬了家：旧版本记的绝对路径失效，按 workdir/名字 在新位置找到工作副本', () => {
  // 真实情况：项目整个挪到另一个目录以后，83 个工作副本的记录都指向不存在的目录
  const { root, repo } = basic();
  const s1 = open(repo);
  write(s1, 'a.h', 'a1\n');
  // 改成旧版本的写法：绝对路径，而且是搬家前的位置
  const f = repo.wsFile('s1');
  const st = JSON.parse(fs.readFileSync(f, 'utf8'));
  st.dir = path.join(path.parse(root).root, 'old-place-that-does-not-exist', 'work', 's1');
  fs.writeFileSync(f, JSON.stringify(st));
  const again = new Repo(root).loadWorkspace('s1');
  assert.equal(again.dir, path.join(root, 'work', 's1'));
  assert.deepEqual(again.status().modified, ['a.h']);
  assert.equal(JSON.parse(fs.readFileSync(f, 'utf8')).dir, 'work/s1', '保存时改成相对路径');
  assert.equal(new Repo(root).findWorkspaceByDir(path.join(root, 'work', 's1')).name, 's1');
});

test('工作副本的目录被删了：提交前先拦住，status 按记录重新铺一份', () => {
  // 编排脚本退役子 session 时直接删目录。以前扫出来是空的，看上去所有文件都删了，一提交就把主线上的文件全删掉
  const { repo } = basic();
  const main = open(repo, undefined, 'main');
  const s1 = open(repo);
  write(s1, 'a.h', 'queued\n');
  s1.commit({ message: '排着的' });
  fs.rmSync(main.dir, { recursive: true });
  assert.throws(() => main.commit({ message: '会把文件全删掉的提交' }), /目录不见了/);
  assert.equal(mainFile(repo, 'kernel.h'), TEN);
  fs.rmSync(s1.dir, { recursive: true });
  const st = s1.status();
  assert.equal(st.rebuilt, true);
  assert.equal(read(s1, 'a.h'), 'queued\n', '排着的提交也铺回去');
  assert.deepEqual([st.modified, st.untracked], [[], []]);
});

test('sync 加 from：只带对方自己改的部分，主线后来的改动不会被它的旧内容冲掉', () => {
  // 真实情况：子 session 基于 v400，主线已经到 v464。直接拿它的文件会把 v464 放宽的分派条件改回去，
  // 主 session 只好另写 port_ws.py，还让每个子 session 在目录里存一份 .base.asc
  const { repo } = basic();
  const main = open(repo, undefined, 'main');
  const s1 = open(repo);
  write(s1, 'kernel.h', edit(TEN, 2, 'by-s1'));
  s1.commit({ message: 's1 的优化' });
  // 主线在这之后又往前走了（主 session 自己的改动）
  write(main, 'kernel.h', edit(TEN, 9, 'main-newer'));
  main.commit({ message: '主线放宽条件' });
  const r = main.sync({ from: 's1' });
  assert.deepEqual(r.merged, ['kernel.h']);
  assert.equal(read(main, 'kernel.h'), edit(edit(TEN, 2, 'by-s1'), 9, 'main-newer'), '主线后来的改动还在');
  assert.equal(r.adopted, 'main');
  assert.deepEqual(main.status().taking.map((t) => [t.rel, t.ws, t.markers]), [['kernel.h', 's1', false]]);
  // 测好以后提交：算作合并了 s1，待合并里不再有它
  const c = main.commit({ message: '合入 s1，已测' });
  assert.equal(c.kind, 'landed');
  assert.equal(main.status().pending.length, 0);
  // s1 同步时不会把自己的改动当成别人的再合一遍
  const y = s1.sync();
  assert.deepEqual(y.conflicts, []);
  assert.equal(read(s1, 'kernel.h'), edit(edit(TEN, 2, 'by-s1'), 9, 'main-newer'));
  assert.deepEqual(s1.status().queued, []);
});

test('在一个验证用的子 session 里拼好几个 session 的成果，主 session 合它时那几个也算合过了', () => {
  // 真实情况：主 session 把几个 worker 的成果拼进 fs04_gate 这样的验证副本，测过再提交，一波合 5–11 个
  const { repo } = basic();
  const main = open(repo, undefined, 'main');
  const s1 = open(repo);
  const s2 = open(repo);
  const gate = open(repo, 'gate');
  write(s1, 'kernel.h', edit(TEN, 2, 'by-s1'));
  s1.commit({ message: 's1' });
  write(s2, 'kernel.h', edit(TEN, 9, 'by-s2'));
  write(s2, 'b.h', 'b-s2\n');
  s2.commit({ message: 's2' });
  gate.sync({ from: 's1' });
  gate.sync({ from: 's2' });
  assert.equal(read(gate, 'kernel.h'), edit(edit(TEN, 2, 'by-s1'), 9, 'by-s2'));
  assert.equal(gate.commit({ message: '拼好 s1+s2，测过' }).kind, 'queued');
  assert.deepEqual([...new Set(main.status().pending.map((p) => p.ws))].sort(), ['gate', 's1', 's2']);
  main.merge({ from: 'gate' });
  assert.deepEqual(main.status().pending, [], 's1、s2 随 gate 一起记成合过了');
  assert.equal(mainFile(repo, 'kernel.h'), edit(edit(TEN, 2, 'by-s1'), 9, 'by-s2'));
  assert.equal(mainFile(repo, 'b.h'), 'b-s2\n');
});

test('主 session 放弃排着的提交：不再出现在待合并里，提交的 session 会被告知，改动还在它的目录里', () => {
  // 真实情况：待合并从 341 涨到 574，排着的提交只能合不能退，编排脚本只好自己过滤、另记「已处理」
  const { repo } = basic();
  const main = open(repo, undefined, 'main');
  const s1 = open(repo);
  const s2 = open(repo);
  write(s1, 'kernel.h', edit(TEN, 2, 'by-s1'));
  s1.commit({ message: '没用的尝试' });
  write(s2, 'a.h', 'a-s2\n');
  s2.commit({ message: '有用的' });
  assert.throws(() => main.merge({ drop: true }), /要写明 from/);
  const d = main.merge({ from: 's1', drop: true });
  assert.deepEqual(d.dropped, [{ ws: 's1', files: ['kernel.h'] }]);
  assert.equal(mainFile(repo, 'kernel.h'), TEN, '主线内容不变');
  assert.deepEqual(main.status().pending.map((p) => p.ws), ['s2']);
  const st = s1.status();
  assert.deepEqual(st.dropped.map((x) => x.rel), ['kernel.h']);
  assert.deepEqual([st.queued, st.modified], [[], ['kernel.h']]);
  assert.equal(read(s1, 'kernel.h'), edit(TEN, 2, 'by-s1'));
  assert.deepEqual(s1.status().dropped, [], '只报一次');
  // 改了以后重新提交，又会排上
  write(s1, 'kernel.h', edit(TEN, 3, 'by-s1-again'));
  s1.commit({ message: '换个思路' });
  assert.deepEqual(main.status().pending.map((p) => p.ws).sort(), ['s1', 's2']);
  main.merge({ from: 's1' });
  assert.equal(mainFile(repo, 'kernel.h'), edit(TEN, 3, 'by-s1-again'));
});

test('测评脚本在工作副本里留下的草稿和缓存不会被提交；缓存也不算共用文件的改动', () => {
  // 真实情况：.base.asc、.last_green_hdrs/*、__pycache__ 进了主线；共用规则 Case/** 匹配到 160 多个 .pyc
  const { root, repo } = project({ 'src/kernel.asc': 'k\n', 'Case/gen.py': 'g\n' }, {
    units: { default: { prefix: 'src', include: ['**'], workdir: 'work' } }, shared: ['Case/**'], lead: true,
  });
  open(repo, undefined, 'main');
  const s1 = open(repo);
  write(s1, 'kernel.asc', 'k-fast\n');
  write(s1, '.base.asc', 'k\n');
  write(s1, '.last_green_hdrs/x.h', 'x\n');
  write(s1, '__pycache__/ref.cpython-314.pyc', 'bytecode');
  writeTree(root, { 'Case/__pycache__/gen.cpython-314.pyc': 'bytecode' });
  const st = s1.status();
  assert.deepEqual(st.modified, ['kernel.asc']);
  assert.deepEqual(st.untracked, ['.base.asc', '.last_green_hdrs/x.h']);
  assert.deepEqual(st.sharedChanged, []);
  const c = s1.commit({ message: '更快的 kernel' });
  assert.deepEqual(c.files, ['kernel.asc']);
  assert.equal(c.id, 's1#1');
  assert.deepEqual(c.untracked, ['.base.asc', '.last_green_hdrs/x.h']);
  // 用 s1#1 引用排着的提交
  write(s1, 'kernel.asc', 'k-experiment\n');
  s1.restore({ file: 'kernel.asc', version: 's1#1' });
  assert.equal(read(s1, 'kernel.asc'), 'k-fast\n');
  assert.throws(() => s1.diff({ file: 'kernel.asc', from: 's1#9' }), /只有 1 次提交/);
  // 配置里另加的 ignore
  repo.config.ignore = ['**/.last_green*/**', '**/.base.asc'];
  repo.saveConfig();
  assert.deepEqual(s1.status().untracked, []);
});

test('编排脚本的文件已经进过版本，后来才加进 ignore：不当成被删掉，也不从主线删', () => {
  // 真实情况：DELTA_FROM_GREEN.diff 进了两个仓库的主线，CASE_BRIEF.md 排进了 Worker 的待合并
  const { repo } = project({ 'kernel.asc': 'k\n', 'DELTA_FROM_GREEN.diff': 'd\n' }, { lead: true });
  const main = open(repo, undefined, 'main');
  const s1 = open(repo);
  write(s1, 'CASE_BRIEF.md', 'brief\n');
  s1.commit({ message: '连说明一起提交了' });
  repo.config.ignore = ['**/CASE_BRIEF.md', '**/DELTA_FROM_GREEN.diff'];
  repo.saveConfig();
  write(s1, 'kernel.asc', 'k-fast\n');
  write(s1, 'DELTA_FROM_GREEN.diff', 'd2\n');
  const st = s1.status();
  assert.deepEqual([st.modified, st.added, st.queued.map((q) => q.rel)], [['kernel.asc'], [], []]);
  const c = s1.commit({ message: '更快的 kernel' });
  assert.deepEqual([c.files, c.skippedDeletes], [['kernel.asc'], []]);
  assert.deepEqual(main.status().pending.map((p) => p.rel), ['kernel.asc']);
  write(main, 'kernel.asc', 'k-main\n');
  assert.equal(main.commit({ message: '主线改 kernel' }).kind, 'landed');
  assert.equal(mainFile(repo, 'DELTA_FROM_GREEN.diff'), 'd\n');
});

test('mg drop：只删删了不丢东西的工作副本；删掉以后它排着的提交从待合并里消失，历史还在', () => {
  const { repo } = basic();
  const main = open(repo, undefined, 'main');
  const s1 = open(repo);
  const s2 = open(repo);
  write(s1, 'a.h', 'a1\n');
  s1.commit({ message: 's1 的' });
  assert.throws(() => repo.dropWorkspace('s1'), /排着等合并。确实不要了就加 --force/);
  assert.throws(() => repo.dropWorkspace('main'), /主 session/);
  const idle = repo.dropWorkspace('s2');
  assert.equal(idle.dirLeft, null);
  assert.ok(!fs.existsSync(s2.dir));
  const forced = repo.dropWorkspace('s1', { force: true });
  assert.match(forced.archived, /^refs\/mg\/archive\/s1\//);
  assert.deepEqual(main.status().pending, []);
  assert.equal(repo.git.tip(forced.archived) !== null, true);
  assert.deepEqual(repo.workspaceNames(), ['main']);
  assert.throws(() => repo.loadWorkspace('s1'), MgError);
});

test('commit 里有一个认不出的文件时，其余照常提交；写了但没改的文件也报出来', () => {
  // 真实情况：一次提交 12 个文件，README.md 没登记成共用文件，整批被拒
  const root = tmpRoot();
  writeTree(root, { 'src/k.h': 'k\n', 'notes/a.md': 'a\n', 'README.md': 'r\n' });
  const { repo } = Repo.init(root, { units: { default: { prefix: 'src', include: ['**'], workdir: 'work' } }, shared: ['notes/**'] });
  const s1 = open(repo);
  write(s1, 'k.h', 'k1\n');
  fs.writeFileSync(path.join(root, 'notes', 'a.md'), 'a1\n');
  fs.writeFileSync(path.join(root, 'README.md'), 'r1\n');
  const r = s1.commit({ message: '一批', files: ['k.h', 'notes/a.md', 'README.md', 'notes'] });
  assert.equal(r.kind, 'landed');
  assert.deepEqual(r.files.map((f) => f.file).sort(), ['k.h', 'notes/a.md']);
  assert.deepEqual(r.invalid, ['README.md']);
  assert.equal(mainFile(repo, 'notes/a.md'), 'a1\n');
});

test('log 的说明截短；写 version 看完整说明和全部文件', () => {
  const { repo } = basic();
  const s1 = open(repo);
  const long = `v509 七路合并：${'很长的说明，'.repeat(80)}`;
  write(s1, 'a.h', 'a1\n');
  write(s1, 'b.h', 'b1\n');
  s1.commit({ message: long });
  const r = s1.log({ version: 'v2' });
  assert.equal(r.full, true);
  assert.equal(r.entries[0].text, long);
  assert.deepEqual(r.entries[0].files, ['a.h', 'b.h']);
  assert.throws(() => s1.log({ version: 'main' }), /写主线版本号/);
});

test('mine 不存在时说清楚它是什么、该写什么', () => {
  // 真实情况：Agent 用 diff to=mine 想看自己现在的内容，只得到「没有保存过冲突前的内容」
  const { repo } = basic();
  const s1 = open(repo);
  assert.throws(() => s1.diff({ file: 'a.h', to: 'mine' }), /mine 只在 commit、sync 或 merge 对这个文件报过冲突之后才有。看现在的内容不用写版本/);
  assert.equal(exists(s1, 'a.h'), true);
  assert.equal(ver(repo), 1);
});

test('存档：测过的那一版存下来，实验失败后整个回去；不排队、不进主线', () => {
  // 真实情况：子 session 把研究稿当提交排进队列（说明里写「研究勿合」），或在目录里放 .last_green.asc，
  // 或者从打包的作业里还原（约 53 次）
  const { repo } = basic();
  const main = open(repo, undefined, 'main');
  const s1 = open(repo);
  write(s1, 'kernel.h', edit(TEN, 2, 'green'));
  const sv = s1.commit({ save: 'green' });
  assert.equal(sv.kind, 'saved');
  assert.equal(sv.files, 3);
  assert.deepEqual(main.status().pending, [], '存档不排队');
  assert.equal(ver(repo), 1, '存档不进主线');
  // 实验：改两个文件，还加了一个新文件
  write(s1, 'kernel.h', edit(TEN, 2, 'bold'));
  write(s1, 'a.h', 'a-bold\n');
  write(s1, 'scratch.h', 'tmp\n');
  assert.match(s1.diff({ file: 'kernel.h', from: 'green' }).text, /^-green$/m);
  const r = s1.restore({ version: 'green' });
  assert.deepEqual(r.restored.sort(), ['a.h', 'kernel.h']);
  assert.equal(read(s1, 'kernel.h'), edit(TEN, 2, 'green'));
  assert.equal(read(s1, 'a.h'), 'a0\n');
  assert.equal(read(s1, 'scratch.h'), 'tmp\n', '存档之后才有的文件不动');
  // 同名再存一次就是新的一份；别人用 s1/green 引用
  write(s1, 'b.h', 'b-green2\n');
  assert.equal(s1.commit({ save: 'green', message: '第二版' }).times, 2);
  const s2 = open(repo);
  assert.match(s2.diff({ file: 'b.h', to: 's1/green' }).text, /^\+b-green2$/m);
  assert.deepEqual(s1.status().saves, ['green']);
  assert.throws(() => s1.commit({ save: 'main' }), /不能叫 base、mine、main/);
  assert.throws(() => s1.restore({ file: 'a.h', version: 'nope' }), /你的存档名（green）/);
});

test('编排脚本自己写的状态文件把 base 写成一个提交号：当成所有文件都基于这个提交', () => {
  const { repo } = basic();
  const s1 = open(repo);
  write(s1, 'a.h', 'a1\n');
  const f = repo.wsFile('s1');
  const st = JSON.parse(fs.readFileSync(f, 'utf8'));
  st.base = repo.tip();
  fs.writeFileSync(f, JSON.stringify(st));
  const again = new Repo(repo.root).loadWorkspace('s1');
  assert.deepEqual(again.status().modified, ['a.h']);
  assert.equal(again.commit({ message: '改 a' }).kind, 'landed');
  assert.equal(mainFile(repo, 'a.h'), 'a1\n');
});

test('files 写目录时，目录里没改的文件不算「写了但没改」', () => {
  const root = tmpRoot();
  writeTree(root, { 'src/k/a.h': 'a\n', 'src/k/b.h': 'b\n', 'notes/x.md': 'x\n', 'notes/y.md': 'y\n' });
  const { repo } = Repo.init(root, { units: { default: { prefix: 'src', include: ['**'], workdir: 'work' } }, shared: ['notes/**'] });
  const s1 = open(repo);
  write(s1, 'k/a.h', 'a1\n');
  fs.writeFileSync(path.join(root, 'notes', 'x.md'), 'x1\n');
  const r = s1.commit({ message: '目录', files: ['k', 'notes', 'k/b.h'] });
  assert.deepEqual(r.files.map((x) => x.file).sort(), ['k/a.h', 'notes/x.md']);
  assert.deepEqual(r.notChanged, ['k/b.h'], '只报直接写了名字的');
});

test('项目被复制了一份：副本里的旧状态文件指向原项目，副本不能去读写原项目的工作副本', () => {
  // 真实情况：为了测试把仓库拷到别处，拷过去的状态文件里还是原项目的绝对路径，status 扫的是原项目的目录
  const { root, repo } = basic();
  const s1 = open(repo);
  write(s1, 'a.h', 'original-wip\n');
  const f = repo.wsFile('s1');
  const st = JSON.parse(fs.readFileSync(f, 'utf8'));
  st.dir = s1.dir; // 旧版本的写法：绝对路径
  fs.writeFileSync(f, JSON.stringify(st));
  const copy = tmpRoot();
  fs.cpSync(path.join(root, '.multigit'), path.join(copy, '.multigit'), { recursive: true }); // 只拷了仓库，没拷 work
  const c1 = new Repo(copy).loadWorkspace('s1');
  assert.equal(c1.dir, path.join(copy, 'work', 's1'));
  c1.status(); // 按记录在副本里重新铺一份
  write(c1, 'a.h', 'copy-change\n');
  c1.commit({ message: '在副本里改' });
  assert.equal(read(s1, 'a.h'), 'original-wip\n', '原项目的工作副本没被碰');
  assert.equal(mainFile(repo, 'a.h'), 'a0\n', '原项目的主线没被碰');
});

test('项目路径经过符号链接时（macOS 的临时目录就是），换一种写法也认得出工作副本和文件', () => {
  const realRoot = fs.realpathSync.native(tmpRoot());
  writeTree(realRoot, { 'a.h': 'a0\n' });
  const { repo } = Repo.init(realRoot);
  const s1 = open(repo);
  const link = path.join(fs.realpathSync.native(tmpRoot()), 'link');
  fs.symlinkSync(realRoot, link, 'junction'); // Linux、macOS 上 'junction' 被忽略，建的是普通目录链接
  const linkWs = path.join(link, 'work', 's1');
  assert.equal(repo.findWorkspaceByDir(linkWs).name, 's1');
  write(s1, 'a.h', 'a1\n');
  const r = s1.commit({ message: '文件名经过链接', files: [path.join(linkWs, 'a.h')] });
  assert.equal(r.kind, 'landed');
  assert.equal(mainFile(repo, 'a.h'), 'a1\n');
  // 反过来：仓库从链接路径打开，按真实路径认工作副本（只读；Windows 上经过 junction 写文件本身就不稳）
  assert.equal(new Repo(link).findWorkspaceByDir(path.join(realRoot, 'work', 's1')).name, 's1');
});
