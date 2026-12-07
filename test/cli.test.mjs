// 命令行入口的测试：真的起进程跑 mg，检查输出和退出码。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TEN, tmpRoot, writeTree } from '../test-support/helpers.mjs';

const MG = fileURLToPath(new URL('../bin/mg.mjs', import.meta.url));

function mg(cwd, ...args) {
  const env = { ...process.env };
  delete env.MG_WORKSPACE;
  delete env.MG_ROOT;
  const r = spawnSync(process.execPath, [MG, ...args], { cwd, encoding: 'utf8', env });
  return { code: r.status, out: r.stdout.trim(), err: r.stderr.trim() };
}

test('命令行：从初始化到主 session 合并，整个流程', () => {
  const root = tmpRoot('mg-cli-');
  writeTree(root, {
    'det/op_kernel/kernel.h': TEN,
    'det/op_host/host.cpp': 'host\n',
    'det/CMakeLists.txt': 'cmake\n',
    'det/NOTES.md': '# notes\n',
    'det/evidence/big.log': 'x',
  });

  const init = mg(root, 'init', '--prefix', 'det', '--include', 'op_host/*,op_kernel/*,CMakeLists.txt', '--workdir', 'det/work', '--shared', 'det/NOTES.md');
  assert.equal(init.code, 0, init.err);
  assert.match(init.out, /导入 4 个文件，成为主线 v1/);
  assert.equal(mg(root, 'init').code, 1, '不能重复初始化');

  assert.match(mg(root, 'open', '--role', 'main').out, /^工作副本 main（主 session） · 目录 det\/work\/main · 主线 v1/);
  assert.match(mg(root, 'open').out, /^工作副本 s1 · 目录 det\/work\/s1/);
  assert.match(mg(root, 'open').out, /^工作副本 s2 /);
  const list = mg(root, 'list').out.split('\n');
  assert.equal(list.length, 4);
  assert.match(list[0], /^main（主 session）\s+det\/work\/main\s+干净/);
  assert.match(list[1], /^s1\s+det\/work\/s1\s+闲着/);
  assert.match(list[3], /有 2 个闲着的工作副本/);

  const s1 = path.join(root, 'det', 'work', 's1');
  const s2 = path.join(root, 'det', 'work', 's2');
  const mainDir = path.join(root, 'det', 'work', 'main');
  assert.deepEqual(fs.readdirSync(s1).sort(), ['CMakeLists.txt', 'op_host', 'op_kernel']);

  // 在工作副本目录里运行，自动认出是哪个
  fs.writeFileSync(path.join(s1, 'op_kernel', 'kernel.h'), TEN.replace('line2\n', 'by-s1\n'));
  assert.match(mg(s1, 'status').out, /已改未提交 \(1\)\s+op_kernel\/kernel\.h/);
  const c1 = mg(path.join(s1, 'op_kernel'), 'commit', '-m', 'unroll by 4');
  assert.match(c1.out, /已提交 1 个文件（s1#1），排着等主 session 合并/);

  // 在项目根运行要指明工作副本
  const noWs = mg(root, 'status');
  assert.equal(noWs.code, 1);
  assert.match(noWs.err, /不知道你要用哪个工作副本/);
  fs.writeFileSync(path.join(s2, 'op_kernel', 'kernel.h'), TEN.replace('line9\n', 'by-s2\n'));
  assert.match(mg(root, 'commit', '--ws', 's2', '-m', 'add prefetch', 'op_kernel/kernel.h').out, /已提交 1 个文件/);

  // 共用文件：只有一份，直接进主线
  fs.writeFileSync(path.join(root, 'det', 'NOTES.md'), '# notes\n- prefetch works\n');
  assert.match(mg(s2, 'commit', '-m', 'notes', path.join(root, 'det', 'NOTES.md')).out, /共用文件已记入主线 v2/);

  const st = mg(mainDir, 'status').out;
  assert.match(st, /待合并：2 个 session，1 个文件/);
  assert.match(st, /^ {2}s2 {2}1 个文件 {2}\S+「add prefetch」 {2}op_kernel\/kernel\.h$/m);
  assert.match(st, /^ {2}s1 {2}1 个文件 {2}\S+「unroll by 4」/m);
  assert.match(st, /几个 session 都改了的文件：op_kernel\/kernel\.h（s1、s2）/);
  const pend = JSON.parse(mg(root, 'pending', '--json').out);
  assert.deepEqual(pend.map((p) => p.ws).sort(), ['s1', 's2']);
  const merged = mg(mainDir, 'merge').out;
  assert.match(merged, /已合并 s1 → v3/);
  assert.match(merged, /已合并 s2 → v4/);
  assert.equal(fs.readFileSync(path.join(mainDir, 'op_kernel', 'kernel.h'), 'utf8'), TEN.replace('line2\n', 'by-s1\n').replace('line9\n', 'by-s2\n'));

  const log = mg(mainDir, 'log', '-n', '2').out.split('\n');
  assert.equal(log.length, 2);
  assert.match(log[0], /^v4\s+s2\s/);
  assert.match(mg(s1, 'sync').out, /更新 \(1\)\s+op_kernel\/kernel\.h/);
  assert.match(mg(s1, 'diff', 'op_kernel/kernel.h', '--from', 'v1', '--to', 'main').out, /^\+by-s2$/m);
  assert.match(mg(s1, 'status').out, /没有未提交的改动/);
});

test('命令行：用错了的时候，退出码非零并说明怎么办', () => {
  const empty = tmpRoot('mg-cli-');
  const noRepo = mg(empty, 'status');
  assert.equal(noRepo.code, 1);
  assert.match(noRepo.err, /还没有 multigit 仓库/);
  assert.equal(mg(empty, 'help').code, 0);
  assert.match(mg(empty).out, /精确到文件级的 git/);

  writeTree(empty, { 'a.h': 'a\n' });
  assert.equal(mg(empty, 'init').code, 0);
  const bad = mg(empty, 'frobnicate', '--ws', 'x');
  assert.equal(bad.code, 1);
  assert.match(mg(empty, 'open').out, /^工作副本 s1 /);
  const s1 = path.join(empty, 'work', 's1');
  assert.match(mg(s1, 'frobnicate').err, /没有 frobnicate 这个命令/);
  const noMsg = mg(s1, 'commit');
  assert.equal(noMsg.code, 1);
  assert.match(noMsg.err, /需要一句说明/);
  assert.match(mg(s1, 'merge').err, /主 session 用的/);
  assert.match(mg(s1, 'status', '--ws', 'ghost').err, /没有名为 ghost/);
  const unknown = mg(s1, 'commit', '-m', 'x', '--fiels', 'a.h');
  assert.equal(unknown.code, 1);
  assert.match(unknown.err, /不认识选项 --fiels/);
});

test('命令行：在项目根运行时 --help 不报错；副本很多时报错只列前几个', () => {
  const root = tmpRoot('mg-cli-');
  writeTree(root, { 'a.h': 'a\n' });
  mg(root, 'init');
  for (let i = 0; i < 14; i++) mg(root, 'open');
  // 真实项目里 mg --help 报「不知道你要用哪个工作副本」，还列出了 271 个副本名
  const h = mg(root, '--help');
  assert.equal(h.code, 0);
  assert.match(h.out, /^mg \d+\.\d+\.\d+：/);
  assert.match(mg(root, 'commit', '--help').out, /^mg commit -m 说明/);
  const err = mg(root, 'status').err;
  assert.match(err, /s1、s10、s11.* 等 14 个（mg list 看全部）/);
  assert.ok(err.length < 200);
});

test('命令行：-C 指定项目；open 认 --ws；share、drop、setup', () => {
  const root = tmpRoot('mg-cli-');
  writeTree(root, { 'src/a.h': 'a\n', 'notes/x.md': 'x\n', 'README.md': 'r\n', 'AGENTS.md': '# 项目规则\n' });
  fs.mkdirSync(path.join(root, '.git', 'info'), { recursive: true });
  const elsewhere = tmpRoot('mg-cli-');
  assert.equal(mg(elsewhere, '-C', root, 'init', '--prefix', 'src', '--shared', 'notes/**').code, 0);
  // 真实项目里子代理跑 mg open --ws g_c12x，建出来的却叫 s2
  assert.match(mg(elsewhere, '-C', root, 'open', '--ws', 'g_c12x').out, /^工作副本 g_c12x /);
  assert.match(mg(elsewhere, '-C', root, 'status', '--ws', 'g_c12x').out, /^工作副本 g_c12x /);

  // README.md 没登记成共用文件：提交其余的，报出它
  fs.writeFileSync(path.join(root, 'notes', 'x.md'), 'x2\n');
  fs.writeFileSync(path.join(root, 'README.md'), 'r2\n');
  const c = mg(elsewhere, '-C', root, 'commit', '--ws', 'g_c12x', '-m', '笔记', 'notes/x.md', 'README.md');
  assert.match(c.out, /已提交 v2/);
  assert.match(c.out, /这些没认出来，没提交：README\.md/);
  assert.match(mg(elsewhere, '-C', root, 'share', 'README.md').out, /已加进 shared：README\.md/);
  assert.match(mg(elsewhere, '-C', root, 'commit', '--ws', 'g_c12x', '-m', 'readme', 'README.md').out, /已提交 v3/);

  // drop：有改动的不删；闲着的一起删
  mg(elsewhere, '-C', root, 'open', 's9');
  fs.writeFileSync(path.join(root, 'work', 'g_c12x', 'a.h'), 'changed\n');
  const refused = mg(elsewhere, '-C', root, 'drop', 'g_c12x');
  assert.equal(refused.code, 1);
  assert.match(refused.err, /1 个文件改了没提交（a\.h）。确实不要了就加 --force/);
  assert.match(mg(elsewhere, '-C', root, 'drop', '--idle').out, /已删除工作副本 s9/);
  assert.ok(!fs.existsSync(path.join(root, 'work', 's9')));
  assert.match(mg(elsewhere, '-C', root, 'drop', 'g_c12x', '--force').out, /已删除工作副本 g_c12x/);
  assert.match(mg(elsewhere, '-C', root, 'list').out, /还没有工作副本/);

  // setup：写 AGENTS.md（夹在标记之间，再运行一次整段换掉，不会重复），让外层 git 忽略
  const s = mg(elsewhere, '-C', root, 'setup', '--claude');
  assert.equal(s.code, 0, s.err);
  const agents = fs.readFileSync(path.join(root, 'AGENTS.md'), 'utf8');
  assert.match(agents, /^# 项目规则\n\n<!-- multigit:begin -->\n## 版本管理（multigit）/);
  assert.match(agents, /`notes\/\*\*`/);
  assert.match(fs.readFileSync(path.join(root, '.git', 'info', 'exclude'), 'utf8'), /^\/\.multigit\/\n\/work\/$/m);
  const mcpJson = JSON.parse(fs.readFileSync(path.join(root, '.mcp.json'), 'utf8'));
  assert.match(mcpJson.mcpServers.multigit.args[0], /mcp\.mjs$/);
  assert.match(mg(elsewhere, '-C', root, 'setup').out, /已经是最新的/);
  assert.equal(fs.readFileSync(path.join(root, 'AGENTS.md'), 'utf8'), agents);
});
