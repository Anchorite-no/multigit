// mg setup：把 multigit 接进一个已经 init 过的项目。可以重复运行，做过的步骤会跳过。
//   1. 往 AGENTS.md 里写使用说明（夹在两行标记之间，再次运行时整段换成新的）
//   2. 让项目原来的 git 忽略 .multigit 和工作副本目录（写在 .git/info/exclude，不改 .gitignore）
//   3. --claude：在项目里写 .mcp.json
//   4. --codex：把 MCP 服务加进 ~/.codex/config.toml（对所有项目生效，改之前留一份备份）
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const MCP = fileURLToPath(new URL('../mcp.mjs', import.meta.url));
const BEGIN = '<!-- multigit:begin -->';
const END = '<!-- multigit:end -->';

export function agentsSection(repo) {
  const shared = repo.config.shared || [];
  const workdirs = [...new Set(Object.values(repo.config.units).map((u) => u.workdir))];
  return [
    BEGIN,
    '## 版本管理（multigit）',
    '',
    '本项目的版本由 multigit 管理，它是精确到文件级的 git，通过 MCP 工具使用。不要对这些文件使用 git 命令。',
    '',
    `- 开始工作前调用 \`status\`。它会给你建一个自己的源码目录（\`${workdirs[0]}/<名字>/\`）并告诉你路径。只在这个目录里改源码，测试、编译时也指向它。`,
    '- 一个改动做完、测好后调用 `commit`，写一句改了什么、为什么。',
    '- 想用别人的成果，或者准备修改大家都在改的文件之前，调用 `sync`。`commit` 或 `sync` 报告冲突时，文件里有标准冲突标记，解决后再 `commit`。',
    ...(shared.length ? [`- 共用文件（${shared.map((g) => `\`${g}\``).join('、')}）全项目只有一份，直接改，\`commit\` 时写明文件名。`] : []),
    '- 负责合并的主 session 第一次调用 `status` 时写 `role: "main"`，之后用 `status` 看别人排着的提交，用 `merge` 合进主线。没有主 session 时，提交直接进主线。',
    '- 派子代理时给它起一个工作副本名写进任务说明：它和你共用一个 MCP 服务，每次调用都要写这个 `workspace`。',
    END,
  ];
}

// 把文件里还没有的行追加到末尾，保持文件原来的换行方式。有追加时返回 true
function addLines(file, lines) {
  const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  const nl = text.includes('\r\n') ? '\r\n' : '\n';
  const have = new Set(text.split(/\r?\n/));
  const missing = lines.filter((l) => !have.has(l));
  if (!missing.length) return false;
  const lead = text && !text.endsWith('\n') ? nl : '';
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, lead + missing.join(nl) + nl);
  return true;
}

function writeAgents(repo) {
  const file = path.join(repo.root, 'AGENTS.md');
  const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  const nl = text.includes('\r\n') ? '\r\n' : '\n';
  const section = agentsSection(repo).join(nl);
  const a = text.indexOf(BEGIN);
  const b = text.indexOf(END);
  if (a >= 0 && b > a) {
    const next = text.slice(0, a) + section + text.slice(b + END.length);
    if (next === text) return 'AGENTS.md 里的 multigit 说明已经是最新的';
    fs.writeFileSync(file, next);
    return '已更新 AGENTS.md 里的 multigit 说明';
  }
  if (/^##\s*版本管理（multigit）/m.test(text)) {
    return 'AGENTS.md 里已经有一段旧的 multigit 说明（没有标记行），没有改动。想换成新的，删掉那段再运行一次';
  }
  const lead = !text ? '' : `${text.endsWith('\n') ? '' : nl}${nl}`;
  fs.writeFileSync(file, `${text}${lead}${section}${nl}`);
  return text ? '已把 multigit 的使用说明追加到 AGENTS.md 末尾' : '已新建 AGENTS.md，写好 multigit 的使用说明';
}

function excludeFromGit(repo) {
  const gitDir = path.join(repo.root, '.git');
  let st;
  try { st = fs.statSync(gitDir); } catch { return '项目不是 git 仓库，不用让 git 忽略什么'; }
  if (!st.isDirectory()) return '.git 不是目录（工作树或子模块），没有改动；需要的话把 .multigit 和工作副本目录加进 .gitignore';
  const dirs = ['/.multigit/', ...new Set(Object.values(repo.config.units).map((u) => `/${String(u.workdir).replace(/^\/+|\/+$/g, '')}/`))];
  return addLines(path.join(gitDir, 'info', 'exclude'), dirs)
    ? `已让项目原来的 git 忽略 ${dirs.join(' ')}（写在 .git/info/exclude）`
    : '项目原来的 git 已经忽略了 .multigit 和工作副本目录';
}

function writeMcpJson(repo) {
  const file = path.join(repo.root, '.mcp.json');
  let cfg = {};
  if (fs.existsSync(file)) {
    try { cfg = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return '.mcp.json 不是合法的 JSON，没有改动'; }
  }
  cfg.mcpServers ||= {};
  const old = cfg.mcpServers.multigit || {};
  // 只换命令和参数，用户自己加的 env（比如 MG_ROOT）等字段留着
  const want = { ...old, command: process.execPath, args: [MCP] };
  if (JSON.stringify(old) === JSON.stringify(want)) return '.mcp.json 里已经有 multigit';
  cfg.mcpServers.multigit = want;
  fs.writeFileSync(file, `${JSON.stringify(cfg, null, 2)}\n`);
  return '已在 .mcp.json 里写好 multigit，Claude Code 打开这个项目时会用到';
}

function writeCodex() {
  const file = process.env.CODEX_CONFIG || path.join(os.homedir(), '.codex', 'config.toml');
  const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  if (/^\[mcp_servers\.multigit\]/m.test(text)) return `${file} 里已经有 multigit`;
  if (text) {
    const bak = `${file}.before-multigit`;
    if (!fs.existsSync(bak)) fs.copyFileSync(file, bak);
  }
  const nl = text.includes('\r\n') ? '\r\n' : '\n';
  // TOML 的单引号字符串不转义，Windows 路径里的反斜杠可以原样写
  const block = ['[mcp_servers.multigit]', `command = '${process.execPath}'`, `args = ['${MCP}']`].join(nl);
  const lead = !text ? '' : `${text.endsWith('\n') ? '' : nl}${nl}`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${text}${lead}${block}${nl}`);
  return `已把 multigit 加进 ${file}${text ? `，原文件备份在 ${file}.before-multigit` : ''}`;
}

export function setup(repo, { claude = false, codex = false, agents = true } = {}) {
  const out = [];
  if (agents) out.push(writeAgents(repo));
  out.push(excludeFromGit(repo));
  if (claude) out.push(writeMcpJson(repo));
  if (codex) out.push(writeCodex());
  out.push('', '负责合并的那个 session，让它第一次调用 status 时写 role 为 main；不需要主 session 时，谁提交谁合。');
  return out;
}
