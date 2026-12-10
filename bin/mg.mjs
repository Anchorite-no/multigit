#!/usr/bin/env node
// 命令行入口，给人和编排脚本用。和 MCP 是同一套命令，另外多几个管理仓库的命令。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Repo, MgError } from '../lib/core.mjs';
import { GitError } from '../lib/git.mjs';
import * as F from '../lib/format.mjs';
import { setup } from '../lib/setup.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const pkg = JSON.parse(fs.readFileSync(path.join(HERE, '..', 'package.json'), 'utf8'));

// 每个命令：用法一行、说明、认得的选项（值为 true 的是开关，不带值）
const COMMANDS = {
  init: {
    usage: 'mg init [--prefix 目录] [--from 目录] [--include 规则,规则] [--workdir 目录] [--shared 规则,规则] [--union 规则] [--ignore 规则] [--lead]',
    help: '在当前目录（或 -C 指的目录）建仓库，把现有文件导入成主线的第一个版本。--from 指定从哪个目录导入源码，不写就从 --prefix 指的目录导入。',
    opts: { prefix: 1, from: 1, include: 1, workdir: 1, shared: 1, union: 1, ignore: 1, lead: true },
  },
  setup: {
    usage: 'mg setup [--claude] [--codex] [--no-agents]',
    help: '把 multigit 接进这个项目：往 AGENTS.md 里写使用说明，让外层 git 忽略 .multigit 和工作副本目录。--claude 另写 .mcp.json；--codex 把 MCP 服务加进 ~/.codex/config.toml。可以重复运行。',
    opts: { claude: true, codex: true, 'no-agents': true },
  },
  open: { usage: 'mg open [名字] [--role main] [--unit 单元]', help: '新建一个工作副本，或者接回已有的。', opts: { role: 1, unit: 1 } },
  list: { usage: 'mg list [--json]', help: '列出所有工作副本：目录、有没有没提交的改动和排着的提交、最近一次提交。', opts: {} },
  status: { usage: 'mg status [--json]', help: '我改了什么，主线上有什么新东西；主 session 还能看到待合并的提交。', opts: {} },
  commit: {
    usage: 'mg commit -m 说明 [文件或目录...] | mg commit --save 名字',
    help: '提交。不写文件时提交全部改动，新文件也算；以点开头的新文件（.last_green 这类测评脚本的备份）要写明。--save 改为存档：给工作副本里现在的全部文件存一份快照，只给自己用，restore --version 名字 回到这里。',
    opts: { message: 1, save: 1 },
  },
  merge: { usage: 'mg merge [文件...] [--from 名字] [--drop]', help: '主 session 用：把排着的提交合进主线。--drop 改为放弃，要同时写 --from 或文件。', opts: { from: 1, drop: true } },
  sync: {
    usage: 'mg sync [文件...] [--from 名字 [--hunks 1,3]]',
    help: '把主线的新版本合进我的工作副本。--from 改为拿某个 session 还没合进主线的改动；再加 --hunks 只拿一个文件里的那几块，块号看 mg diff 文件 --to 名字。',
    opts: { from: 1, hunks: 1 },
  },
  pending: { usage: 'mg pending [--from 名字] [--json]', help: '全部排着等合并的提交，不分页。', opts: { from: 1 } },
  log: { usage: 'mg log [文件 | v12] [-n 条数]', help: '提交记录。写 v12 这样的版本号时看那一个版本的完整说明和全部文件。', opts: { limit: 1, version: 1 } },
  diff: {
    usage: 'mg diff 文件 [--from 版本] [--to 版本]',
    help: '版本可以写 base、mine、main、v12、某个 session 的名字、s3#4 或存档名。只写 --to 某个 session 时，看它自己对这个文件改了什么，每块编号，给 sync --hunks 用。',
    opts: { from: 1, to: 1 },
  },
  restore: { usage: 'mg restore [文件] [--version 版本]', help: '恢复文件，版本写法同 diff。不写文件就是全部改过的已有文件。', opts: { version: 1 } },
  drop: {
    usage: 'mg drop 名字... [--force] [--keep-dir] | mg drop --idle',
    help: '删掉工作副本：状态和目录都删，排着的提交不再出现在待合并里，提交历史留在 refs/mg/archive/。默认只删没有未提交改动、没有新文件、没有排着的提交的；--idle 删掉所有这样的子 session 副本。',
    opts: { force: true, 'keep-dir': true, idle: true },
  },
  share: { usage: 'mg share 规则...', help: '把路径规则加进共用文件（全项目一份，大家直接改，commit 时写明文件名）。', opts: {} },
  ignore: { usage: 'mg ignore 规则...', help: '把路径规则加进不进版本的文件。缓存（__pycache__、*.pyc、node_modules 等）本来就不进。', opts: {} },
  gc: { usage: 'mg gc', help: '把仓库里的松散对象打包，用久了的仓库能小很多、快一些。', opts: {} },
  mcp: { usage: 'mg mcp', help: '在标准输入输出上运行 MCP 服务，给 Agent 用。', opts: {} },
  version: { usage: 'mg version', help: '版本号。', opts: {} },
  help: { usage: 'mg help [命令]', help: '用法。', opts: {} },
};
const GLOBAL = { C: 1, ws: 1, json: true, help: true };
const ALIAS = { m: 'message', n: 'limit', h: 'help' };

// 终端里中文占两格
const cols = (s) => [...s].reduce((n, c) => n + (c.codePointAt(0) >= 0x2e80 ? 2 : 1), 0);

function usage(cmd) {
  if (cmd && COMMANDS[cmd]) return `${COMMANDS[cmd].usage}\n  ${COMMANDS[cmd].help}`;
  const width = 40;
  const lines = Object.values(COMMANDS).map((c) => {
    const w = cols(c.usage);
    const u = w > width ? `${c.usage}\n${' '.repeat(width + 2)}` : c.usage + ' '.repeat(width - w);
    return `  ${u}  ${c.help.split('。')[0]}`;
  });
  return [
    `mg ${pkg.version}：精确到文件级的 git，给几个 Agent 在同一个项目里并行用`,
    '',
    ...lines,
    '',
    '全局选项：',
    '  -C 目录      在这个目录里找仓库（默认当前目录，或环境变量 MG_ROOT）',
    '  --ws 名字    用哪个工作副本（默认环境变量 MG_WORKSPACE，或当前目录所在的那个）',
    '  --json       输出 JSON，给脚本用（status、list、pending、commit、merge、sync、log）',
    '',
    'mg help 命令  看一个命令的详细说明',
  ].join('\n');
}

function parse(argv) {
  const opts = { _: [] };
  let cmd = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') { opts._.push(...argv.slice(i + 1)); break; }
    if (/^-{1,2}[^-]/.test(a)) {
      let key = a.replace(/^-+/, '');
      let val;
      const eq = key.indexOf('=');
      if (eq >= 0) { val = key.slice(eq + 1); key = key.slice(0, eq); }
      key = ALIAS[key] || key;
      const spec = GLOBAL[key] ?? (cmd && COMMANDS[cmd] ? COMMANDS[cmd].opts[key] : undefined);
      if (spec === undefined) throw new MgError(`${cmd ? `mg ${cmd} ` : ''}不认识选项 ${a}。${cmd ? `用法：${COMMANDS[cmd].usage}` : '运行 mg help 看用法。'}`);
      if (spec === true) opts[key] = true;
      else {
        if (val === undefined) val = argv[++i];
        if (val === undefined) throw new MgError(`选项 ${a} 后面要跟一个值`);
        opts[key] = val;
      }
    } else if (!cmd) {
      cmd = a;
      if (!COMMANDS[cmd]) throw new MgError(`没有 ${cmd} 这个命令。运行 mg help 看用法。`);
    } else opts._.push(a);
  }
  return { cmd, opts };
}

const csv = (s) => (s ? s.split(',').map((x) => x.trim()).filter(Boolean) : undefined);

function currentWorkspace(repo, opts, cwd) {
  const name = opts.ws || process.env.MG_WORKSPACE;
  const ws = name ? repo.loadWorkspace(name) : repo.findWorkspaceByDir(cwd);
  if (!ws) {
    const names = repo.workspaceNames();
    const some = names.length > 10 ? `${names.slice(0, 10).join('、')} 等 ${names.length} 个（mg list 看全部）` : names.join('、');
    throw new MgError(`不知道你要用哪个工作副本。${names.length ? `已有：${some}。用 --ws 名字 指定，` : ''}或者先运行 mg open 建一个。`);
  }
  ws.cwd = cwd;
  return ws;
}

function out(opts, value, text) {
  console.log(opts.json ? JSON.stringify(value, null, 1) : text);
}

async function main() {
  const { cmd, opts } = parse(process.argv.slice(2));
  if (!cmd || cmd === 'help') return console.log(usage(opts._[0]));
  if (opts.help) return console.log(usage(cmd));
  if (cmd === 'version') return console.log(pkg.version);
  if (cmd === 'mcp') {
    await import(pathToFileURL(path.join(HERE, '..', 'mcp.mjs')).href);
    return undefined;
  }

  const cwd = opts.C ? path.resolve(opts.C) : process.cwd();
  if (cmd === 'init') {
    const workdir = opts.workdir || 'work';
    const init = { lead: !!opts.lead, shared: csv(opts.shared), union: csv(opts.union), ignore: csv(opts.ignore) };
    if (opts.prefix || opts.include || opts.workdir || opts.from) {
      const unit = { prefix: opts.prefix || '', include: csv(opts.include) || ['**'], workdir };
      if (opts.from) unit.from = opts.from;
      init.units = { default: unit };
    }
    return console.log(F.fmtInit(Repo.init(cwd, init), cwd));
  }

  const repo = Repo.find(opts.C ? cwd : (process.env.MG_ROOT || cwd));

  switch (cmd) {
    case 'setup': return console.log(setup(repo, { claude: !!opts.claude, codex: !!opts.codex, agents: !opts['no-agents'] }).join('\n'));
    case 'open': {
      const { ws, created } = repo.openWorkspace({ name: opts._[0] || opts.ws, role: opts.role, unit: opts.unit, cwd });
      return console.log(F.fmtStatus(ws.status(), { created }));
    }
    case 'list': {
      const h = repo.config.lead ? repo.history() : undefined;
      const infos = repo.workspaceNames().map((n) => {
        try { return repo.inspect(n, h); } catch (e) { if (e instanceof MgError) return { name: n, broken: e.message }; throw e; }
      });
      return out(opts, infos, F.fmtList(infos));
    }
    case 'pending': {
      const p = repo.pendingList(opts.from ? { ws: opts.from } : {});
      return out(opts, p, p.length ? F.pendingLines(p, { all: true }).slice(0, -1).join('\n') : '没有排着的提交。');
    }
    case 'drop': {
      let names = opts._;
      if (opts.idle) {
        const h = repo.config.lead ? repo.history() : undefined;
        names = repo.workspaceNames().filter((n) => {
          let i;
          try { i = repo.inspect(n, h); } catch (e) { if (e instanceof MgError) return repo.abandoned(n); throw e; }
          return i.role !== 'main' && !i.missing && !i.modified.length && !i.untracked.length && !i.queued.length;
        });
      }
      if (!names.length && !opts.idle) throw new MgError(`要写明删哪个工作副本。用法：${COMMANDS.drop.usage}`);
      return console.log(F.fmtDrop(names.map((n) => repo.dropWorkspace(n, { force: !!opts.force, keepDir: !!opts['keep-dir'] }))));
    }
    case 'share':
    case 'ignore': {
      if (!opts._.length) throw new MgError(`要写明路径规则。用法：${COMMANDS[cmd].usage}`);
      const key = cmd === 'share' ? 'shared' : 'ignore';
      const have = new Set(repo.config[key] || []);
      const added = opts._.map((g) => g.replace(/\\/g, '/')).filter((g) => !have.has(g));
      repo.config[key] = [...have, ...added];
      repo.saveConfig();
      return console.log(added.length ? `已加进 ${key}：${added.join('  ')}` : `${key} 里已经有这些规则了。`);
    }
    case 'gc': {
      const r = repo.gc();
      return console.log(`已整理：${(r.beforeKB / 1024).toFixed(1)} MB → ${(r.afterKB / 1024).toFixed(1)} MB`);
    }
    default: break;
  }

  const ws = currentWorkspace(repo, opts, cwd);
  const files = opts._.length ? opts._ : undefined;
  switch (cmd) {
    case 'status': { const s = ws.status(); return out(opts, s, F.fmtStatus(s)); }
    case 'commit': { const r = ws.commit({ message: opts.message, files, save: opts.save }); return out(opts, r, F.fmtCommit(r)); }
    case 'merge': { const r = ws.merge({ files, from: opts.from, drop: !!opts.drop }); return out(opts, r, F.fmtMerge(r)); }
    case 'sync': { const r = ws.sync({ files, from: opts.from, hunks: csv(opts.hunks) }); return out(opts, r, F.fmtSync(r)); }
    case 'log': { const r = ws.log({ file: opts._[0], limit: opts.limit ? Number(opts.limit) : 10, version: opts.version }); return out(opts, r, F.fmtLog(r)); }
    case 'diff': { const r = ws.diff({ file: opts._[0], from: opts.from, to: opts.to }); return out(opts, r, F.fmtDiff(r)); }
    case 'restore': { const r = ws.restore({ file: opts._[0], version: opts.version }); return out(opts, r, F.fmtRestore(r)); }
    default: throw new MgError(`没有 ${cmd} 这个命令。运行 mg help 看用法。`);
  }
}

main().catch((e) => {
  if (e instanceof MgError || e instanceof GitError) {
    console.error(e.message);
    process.exit(1);
  }
  console.error(e.stack || e);
  process.exit(2);
});
