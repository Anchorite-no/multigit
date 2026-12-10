// 把核心库返回的结果写成几行文字。命令行和 MCP 共用，目标是让 Agent 读到的内容尽量短。
//
// 真实项目里最长的一次 status 有 6 万多字符：主 session 那里排着 574 个待合并的文件，
// 每个文件一行，每行带着几个 session 的完整提交说明（中位数 400 多字）。所以这里的规矩是：
// 列表都有上限，说明都截短，待合并按 session 汇总，要看细节时告诉 Agent 用哪个命令。
const MAX_LIST = 12;
const MAX_PENDING_WS = 15;
const MAX_RANGES = 5;

function list(items, max = MAX_LIST) {
  if (items.length <= max) return items.join('  ');
  return `${items.slice(0, max).join('  ')}  …另有 ${items.length - max} 个`;
}

// 截短一行说明。按字符数算，中文一个字算一个
export function clip(text, max = 60) {
  const one = String(text || '').replace(/\s+/g, ' ').trim();
  const chars = [...one];
  return chars.length <= max ? one : `${chars.slice(0, max - 1).join('')}…`;
}

function ago(ms, now = Date.now()) {
  const m = Math.max(0, Math.round((now - ms) / 60000));
  if (m < 1) return '刚刚';
  if (m < 60) return `${m} 分钟前`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h} 小时前`;
  return `${Math.round(h / 24)} 天前`;
}

function who(info) {
  if (!info) return '主线';
  if (info.version == null) return info.author;
  return `${info.author} 的 v${info.version}`;
}

function ranges(lines) {
  if (!lines || !lines.length) return '';
  const shown = lines.slice(0, MAX_RANGES).map(([a, b]) => `${a}–${b}`).join('、');
  return lines.length > MAX_RANGES ? `（第 ${shown} 行等）` : `（第 ${shown} 行）`;
}

function conflictLine(c) {
  // sync 写了 from 时：目录里没动，要用对方的版本就整个换成它的
  if (c.from && c.reason === 'deleted-here') return `  ${c.file}  你删除了它，${c.from} 改过它；你的目录没动，要用 ${c.from} 的版本就 restore(文件, "${c.from}")`;
  if (c.from && c.reason === 'binary') return `  ${c.file}  是二进制文件，没法合并；你的目录没动，要用 ${c.from} 的版本就 restore(文件, "${c.from}")`;
  if (c.reason === 'deleted-on-main') return `  ${c.file}  主线上已被删除，你的内容保留着；再次 commit 会把它重新加回去`;
  if (c.reason === 'deleted-here') return `  ${c.file}  你删除了它，但主线上有人改过，已恢复成主线的版本；仍要删除就再删一次`;
  if (c.reason === 'binary') return `  ${c.file}  是二进制文件，没法合并；再次 commit 会用你的版本，restore 则改用主线的`;
  return `  ${c.file}  与 ${who(c.with)} 有 ${c.conflicts} 处冲突${ranges(c.lines)}，冲突标记已写入文件`;
}

function extras(r, out) {
  if (r.kind !== 'nothing' && r.notChanged && r.notChanged.length) {
    out.push(`你写了但没有改动、没有提交的文件：${list(r.notChanged, 6)}（改的是不是别的目录里的那一份？）`);
  }
  if (r.added && r.added.length) out.push(`其中新文件 (${r.added.length})   ${list(r.added, 6)}`);
  if (r.untracked && r.untracked.length) {
    out.push(`以点开头的新文件没提交：${list(r.untracked, 6)}。要提交就在 files 里写明`);
  }
  if (r.invalid && r.invalid.length) {
    out.push(`这些没认出来，没提交：${list(r.invalid, 6)}。它们不在你的工作副本里，也不是登记过的共用文件；要设成共用文件就运行 mg share 路径`);
  }
}

export function fmtStatus(s, { created = false } = {}) {
  const out = [`工作副本 ${s.name}${s.role === 'main' ? '（主 session）' : ''} · 目录 ${s.relDir || s.dir} · 主线 v${s.version}`];
  if (created) out.push(`这是刚建好的工作副本，只在这个目录里改源码：${s.dir}`);
  if (s.rebuilt) out.push('这个目录之前不见了，已按记录重新铺好（包括你排着的提交）。');
  if (s.holder) out.push(`注意：进程 ${s.holder.pid} 也在用这个工作副本。一个工作副本只能给一个 session 用；要另开一个，调用 status 写一个新的 workspace 名字。`);
  const head = out.length;
  // 从别的 session 拿来、还没提交的文件只报一次，不再重复出现在「有冲突」和「已改未提交」里
  const taking = s.taking || [];
  const takingSet = new Set(taking.map((t) => t.rel));
  const conflicted = s.conflicted.filter((f) => !takingSet.has(f));
  const modified = [...s.modified.filter((f) => !takingSet.has(f)), ...(s.added || []).filter((f) => !takingSet.has(f)).map((f) => `${f}（新）`)];
  const resolving = taking.filter((t) => t.markers);
  const adopted = taking.filter((t) => !t.markers);
  if (conflicted.length) out.push(`有冲突待解决 (${conflicted.length})   ${list(conflicted)}`);
  if (resolving.length) out.push(`正在手工合并 (${resolving.length})   ${list(resolving.map((t) => `${t.rel}←${t.ws}`))}   去掉冲突标记后 commit；不合了就 restore(文件)`);
  if (adopted.length) out.push(`从别的 session 拿来、还没提交 (${adopted.length})   ${list(adopted.map((t) => `${t.rel}←${t.ws}`))}   ${s.role === 'main' ? 'commit 后算合进主线' : 'commit 后随你的提交一起排队'}；不要了就 restore(文件)`);
  if (modified.length) out.push(`已改未提交 (${modified.length})   ${list(modified)}`);
  if (s.untracked && s.untracked.length) out.push(`以点开头的新文件 (${s.untracked.length})   ${list(s.untracked, 6)}   commit 不会带上，要提交就在 files 里写明`);
  if (s.queued.length) out.push(`已提交、等主 session 合并 (${s.queued.length})   ${list(s.queued.map((q) => q.rel))}`);
  if (s.dropped && s.dropped.length) {
    out.push(`主 session 没有采用你的提交 (${s.dropped.length})   ${list(s.dropped.map((d) => `${d.rel}「${clip(d.message, 30)}」`), 6)}   改动还在你的目录里，现在算已改未提交`);
  }
  if (s.behind.length) {
    out.push(`主线有更新 (${s.behind.length})`);
    for (const b of s.behind.slice(0, MAX_LIST)) {
      const info = b.info ? `v${b.info.version} ${b.info.author}「${clip(b.info.subject, 40)}」` : '';
      out.push(`  ${b.rel}  ${info}${b.deleted ? '（已删除）' : ''}${b.needMerge ? '  ← 你也改过，同步或提交时会合并' : ''}`);
    }
    if (s.behind.length > MAX_LIST) out.push(`  …另有 ${s.behind.length - MAX_LIST} 个，sync 会一起拿到`);
  }
  if (s.pending.length) out.push(...pendingLines(s.pending));
  if (s.sharedChanged.length) out.push(`共用文件有改动未提交 (${s.sharedChanged.length})   ${list(s.sharedChanged, 6)}   不一定是你改的；提交时要写明文件名`);
  if (out.length === head) out.push('没有未提交的改动，主线上也没有新东西。');
  if (s.saves && s.saves.length) out.push(`存档 (${s.saves.length})   ${list(s.saves, 8)}   restore(version="名字") 回到存档`);
  return out.join('\n');
}

// 主 session 看到的待合并：按 session 汇总，新的在前
export function pendingLines(pending, { all = false } = {}) {
  const byWs = new Map();
  for (const p of pending) {
    if (!byWs.has(p.ws)) byWs.set(p.ws, { ws: p.ws, files: [], time: 0, subject: '' });
    const g = byWs.get(p.ws);
    g.files.push(p.rel);
    if (p.time >= g.time) { g.time = p.time; g.subject = p.subject; }
  }
  const groups = [...byWs.values()].sort((a, b) => b.time - a.time);
  const files = new Set(pending.map((p) => p.rel));
  const out = [`待合并：${groups.length} 个 session，${files.size} 个文件（新的在前）`];
  const shown = all ? groups : groups.slice(0, MAX_PENDING_WS);
  for (const g of shown) {
    out.push(`  ${g.ws}  ${g.files.length} 个文件  ${ago(g.time)}「${clip(g.subject, all ? 120 : 50)}」  ${list(g.files.sort(), all ? 1000 : 5)}`);
  }
  if (groups.length > shown.length) out.push(`  …另有 ${groups.length - shown.length} 个 session 更早的提交（mg pending 看全部；不要的用 merge 加 drop 放弃）`);
  const touched = new Map();
  for (const p of pending) {
    if (!touched.has(p.rel)) touched.set(p.rel, []);
    touched.get(p.rel).push(p.ws);
  }
  const shared = [...touched].filter(([, ws]) => ws.length > 1);
  if (shared.length) {
    const names = (ws) => (ws.length <= 3 ? ws.join('、') : `${ws.slice(0, 3).join('、')} 等 ${ws.length} 个`);
    out.push(`  几个 session 都改了的文件：${list(shared.map(([rel, ws]) => `${rel}（${names(ws)}）`), 4)}`);
  }
  out.push('  看改动：diff(文件, from="main", to="s3")；先拿到自己目录里测：sync(from="s3")；直接合：merge(from="s3")');
  return out;
}

export function fmtCommit(r) {
  if (r.kind === 'saved') {
    return `已存档 ${r.label}（${r.files} 个文件${r.times > 1 ? `，这个名字第 ${r.times} 次存` : ''}），只给你自己用，不排队、不进主线。之后 restore(version="${r.label}") 整个回到这里，diff 的版本也能写 ${r.label}。`;
  }
  if (r.kind === 'nothing') {
    const out = ['没有要提交的改动。'];
    if (r.notChanged && r.notChanged.length) out.push(`这些文件没有变化：${list(r.notChanged)}`);
    if (r.skippedDeletes && r.skippedDeletes.length) out.push(`删除文件要由主 session 来做：${list(r.skippedDeletes)}`);
    extras(r, out);
    return out.join('\n');
  }
  if (r.kind === 'unresolved') {
    return `未提交 · ${list(r.files)} 里还有冲突标记，解决后再 commit。\n想取回自己冲突前的内容：restore(文件, "mine")`;
  }
  if (r.kind === 'queued') {
    const out = [];
    if (r.files.length) out.push(`已提交 ${r.files.length} 个文件（${r.id}），排着等主 session 合并：${list(r.files)}`);
    if (r.shared) out.push(`共用文件已记入主线 v${r.shared.version}：${list(r.shared.files)}`);
    if (r.skippedDeletes.length) out.push(`删除文件要由主 session 来做，这次没有提交：${list(r.skippedDeletes)}`);
    extras(r, out);
    return out.join('\n');
  }
  if (r.kind === 'landed') {
    if (r.noop) {
      const out = [`主线上已经是这些内容，没有产生新版本（主线 v${r.version}）。`];
      extras(r, out);
      return out.join('\n');
    }
    const out = [`已提交 v${r.version} · ${r.files.length} 个文件`];
    for (const f of r.files.slice(0, 30)) {
      let how = '直接提交';
      if (f.how === 'merged') how = `已与 ${who(f.with)} 自动合并，结果已写回工作副本`;
      else if (f.how === 'same') how = '主线上已经是同样的内容';
      else if (f.how === 'shared') how = '共用文件';
      else if (f.deleted) how = '已删除';
      out.push(`  ${f.file}  ${how}`);
    }
    if (r.files.length > 30) out.push(`  …另有 ${r.files.length - 30} 个`);
    if (r.behind) out.push(`主线上还有 ${r.behind} 个文件有未合并的更新，需要时 sync。`);
    extras(r, out);
    return out.join('\n');
  }
  if (r.kind === 'conflict') {
    const out = [`未提交 · 和主线 v${r.version} 有冲突，这一组文件都没有进主线`];
    for (const c of r.files) out.push(conflictLine(c));
    if (r.merged.length) out.push(`另有 ${r.merged.length} 个文件已自动合并并写回：${list(r.merged)}`);
    out.push('解决后再次 commit。冲突前的内容可用 restore(文件, "mine") 取回。');
    extras(r, out);
    return out.join('\n');
  }
  return JSON.stringify(r);
}

export function fmtSync(r) {
  if (!r.updated.length && !r.merged.length && !r.conflicts.length) {
    return r.from ? `${r.from} 没有你这里还没有的改动。` : `已经是最新（主线 v${r.version}）。`;
  }
  const picked = r.picked && r.picked.hunks.length < r.picked.total;
  const out = [r.from
    ? (picked
      ? `从 ${r.from} 拿了 ${r.picked.file} 的第 ${r.picked.hunks.join('、')} 块（共 ${r.picked.total} 块），主线后来的改动不会被冲掉`
      : `从 ${r.from} 拿来了它还没合进主线的改动（只带它自己改的部分，主线后来的改动不会被冲掉）`)
    : `已同步到主线 v${r.version}`];
  if (r.updated.length) out.push(`更新 (${r.updated.length})   ${list(r.updated)}`);
  if (r.merged.length) out.push(`自动合并 (${r.merged.length})   ${list(r.merged)}   你的改动都保留着`);
  if (r.conflicts.length) {
    out.push(`有冲突 (${r.conflicts.length})`);
    for (const c of r.conflicts.slice(0, MAX_LIST)) out.push(conflictLine(c));
    if (r.conflicts.length > MAX_LIST) out.push(`  …另有 ${r.conflicts.length - MAX_LIST} 个文件有冲突`);
    out.push('冲突前的内容可用 restore(文件, "mine") 取回。');
  }
  if (picked) out.push(`只拿了一部分，${r.from} 的这次提交还排着：剩下的以后还能拿，不要了就 merge(from="${r.from}", drop=true)。拿来的这几块测好后照常 commit。`);
  if (r.adopted === 'main') out.push('测好以后 commit，就算把这些合进主线了；不要了就 restore(文件)。');
  if (r.adopted === 'worker') out.push('commit 后随你的提交一起排队，主 session 合你的时候这些也算合过了；不要了就 restore(文件)。');
  out.push('上面这些文件的内容变了，之前读到的已经过时。');
  return out.join('\n');
}

export function fmtMerge(r) {
  if (r.dropped) {
    if (!r.dropped.length) return '没有符合条件的排着的提交。';
    const out = r.dropped.map((d) => `已放弃 ${d.ws} 排着的提交：${list(d.files, 6)}`);
    out.push(`记在主线 v${r.version}，它们不再出现在待合并里；那几个 session 下次 status 会看到。`);
    if (r.stillHere.length) out.push(`你的目录里还有从它们拿来的内容：${list(r.stillHere)}，不要就 restore(文件)`);
    return out.join('\n');
  }
  if (!r.merged.length && !r.conflicts.length && !r.blocked.length) return '没有排着的提交。';
  const out = [];
  for (const m of r.merged) out.push(`已合并 ${m.ws} → v${m.version}：${list(m.files.map((f) => f.file))}`);
  for (const c of r.conflicts) {
    for (const f of c.files) {
      if (f.reason) out.push(`${c.ws} 的 ${f.file} 没法自动处理（${f.reason}），请手工决定后 commit`);
      else out.push(`${c.ws} 的 ${f.file} 自动合不了，有 ${f.conflicts} 处冲突${ranges(f.lines)}，冲突标记已写进你的工作副本`);
    }
    out.push(`  解决后 commit，就算把 ${c.ws} 合完了；想跳过它就 restore(文件)；不要它了就 merge(from="${c.ws}", drop=true)。`);
  }
  for (const b of r.blocked) out.push(`${b.ws} 的提交和主线有冲突，而你自己对 ${list(b.files)} 有未提交的改动。先提交或 restore，再 merge。`);
  if (r.follow) {
    if (r.follow.merged.length) out.push(`你自己没提交的改动已经和刚合进来的内容合到一起：${list(r.follow.merged)}`);
    if (r.follow.conflicts.length) {
      out.push('你自己没提交的改动和刚合进来的内容有冲突：');
      for (const c of r.follow.conflicts) out.push(conflictLine(c));
      out.push('冲突前的内容可用 restore(文件, "mine") 取回。');
    }
  }
  return out.join('\n');
}

function when(t) {
  const d = new Date(t);
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function fmtLog(r) {
  if (!r.entries.length) return r.file ? `${r.file} 还没有提交记录。` : '主线上还没有提交。';
  if (r.full) {
    const e = r.entries[0];
    return [`v${e.version}  ${e.author}  ${when(e.time)}`, e.text, `文件 (${e.files.length})   ${list(e.files, 40)}`].join('\n');
  }
  const out = r.entries.map((e) => {
    const files = r.file ? '' : `  [${list(e.files, 4)}]`;
    return `v${e.version}  ${e.author}  ${when(e.time)}  ${clip(e.subject, 80)}${files}`;
  });
  if (r.entries.some((e) => [...String(e.subject)].length > 80)) out.push('说明截短了，看某个版本的完整说明和全部文件：log("v12")');
  return out.join('\n');
}

export function fmtDiff(r) {
  if (r.session) {
    const out = [`${r.session} 对 ${r.file} 的改动（相对它当初拿到的版本），共 ${r.hunks} 块：`, r.text];
    if (r.shownHunks < r.hunks) out.push(`…后面还有 ${r.hunks - r.shownHunks} 块没显示（第 ${r.shownHunks + 1}–${r.hunks} 块）`);
    out.push(`只要其中几块：sync(from="${r.session}", files=["${r.file}"], hunks=[1, 3])；全要：sync(from="${r.session}") 或 merge(from="${r.session}")`);
    return out.join('\n');
  }
  if (!r.text) return `${r.file} 没有差别。`;
  const out = [`${r.file}：${r.from} → ${r.to}`, r.text];
  if (r.truncated) out.push(`…还有 ${r.truncated} 行没显示（共 ${r.lines} 行）`);
  return out.join('\n');
}

export function fmtRestore(r) {
  if (!r.restored.length) return '没有需要恢复的文件。';
  const out = [`已恢复 ${r.restored.length} 个文件${r.version ? `到 ${r.version}` : ''}：${list(r.restored)}`];
  for (const f of r.overwriteWarning) out.push(`${f} 已换回你冲突前的内容。现在提交会覆盖主线上别人对它的改动。`);
  for (const s of r.shared || []) {
    out.push(`${s.file} 是共用文件，全项目只有一份：它上面没提交的改动（不管是谁的）已经换掉了。${s.old ? '现在的内容和主线上的最新版本不一样，要让它成为新版本就 commit 并写明文件名。' : ''}`);
  }
  return out.join('\n');
}

export function fmtInit(r, root) {
  return `已建好 multigit 仓库：${root}\n导入 ${r.files} 个文件，成为主线 v${r.version}。`;
}

// mg list：每个工作副本一行
export function fmtList(infos, { now = Date.now() } = {}) {
  if (!infos.length) return '还没有工作副本。';
  const out = [];
  let idle = 0;
  for (const i of infos) {
    if (i.broken) { out.push(`${i.name}  ${i.broken}`); continue; }
    const bits = [];
    if (i.missing) bits.push('目录不见了');
    if (i.modified.length) bits.push(`${i.modified.length} 个已改未提交`);
    if (i.untracked.length) bits.push(`${i.untracked.length} 个新文件`);
    if (i.queued.length) bits.push(`${i.queued.length} 个排着`);
    if (!bits.length && i.role !== 'main') { bits.push('闲着'); idle++; }
    const last = i.lastCommit ? `，最近提交 ${ago(i.lastCommit, now)}` : '';
    out.push(`${i.name}${i.role === 'main' ? '（主 session）' : ''}  ${i.relDir || i.dir}  ${bits.join('，') || '干净'}${last}`);
  }
  if (idle) out.push(`有 ${idle} 个闲着的工作副本（没有改动、没有排着的提交），用 mg drop --idle 一起删掉。`);
  return out.join('\n');
}

export function fmtDrop(results) {
  const out = [];
  for (const r of results) {
    let line = `已删除工作副本 ${r.name}`;
    if (r.queued) line += `，它排着的 ${r.queued} 个文件的提交不再出现在待合并里`;
    if (r.archived) line += `（提交历史留在 ${r.archived}）`;
    out.push(line);
    if (r.dirLeft) out.push(`  目录没有删：${r.dirLeft}`);
    if (r.role === 'main') out.push('  它是主 session 的工作副本。子 session 的提交仍会排队，直到有新的主 session（status 时写 role 为 main）。');
  }
  return out.join('\n') || '没有要删的工作副本。';
}
