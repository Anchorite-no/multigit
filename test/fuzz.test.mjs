// 随机操作序列。每个参与者只改一个共用文件里属于自己的几行，所以任何时刻的正确答案都能算出来：
//   主线上每个人的行 = 这个人最近一次进了主线的值；
//   每个人目录里自己的行 = 他最近写下的值（没提交的改动永远不能丢）；
//   这种改法永远不该出现冲突。
// 种子固定，失败时会打印种子和完整的操作序列。MG_FUZZ_SEEDS 可以调大种子数。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { project, open, mainFile, rng, slotModel } from '../test-support/helpers.mjs';

const PEOPLE = 3;
const SLOTS = 3;
const FILE = 'shared.txt';
const { zero, render, parse } = slotModel(PEOPLE, SLOTS);
const SEEDS = Number(process.env.MG_FUZZ_SEEDS || 6);
const STEPS = Number(process.env.MG_FUZZ_STEPS || 50);

function harness(seed, lead) {
  const rand = rng(seed);
  const pick = (n) => Math.floor(rand() * n);
  const { repo } = project({ [FILE]: render(zero()) });
  // 有主 session 时，0 号是主 session，其余是子 session
  const ws = lead ? [open(repo, undefined, 'main'), open(repo), open(repo)] : [open(repo), open(repo), open(repo)];
  const mine = zero(); // 每个人自己那几行最近写下的值
  const main = zero(); // 主线上应有的值
  const queued = Array(PEOPLE).fill(null); // 子 session 排着的那次提交里的值
  const pend = Array(PEOPLE).fill(false); // 它现在有没有排着、还没合也没被放弃的提交
  const trace = [];
  let counter = 0;
  const fileOf = (s) => parse(fs.readFileSync(ws[s].abs(FILE), 'utf8'));
  const fail = (msg) => `种子 ${seed}：${msg}\n操作序列：\n  ${trace.join('\n  ')}`;

  const check = () => {
    assert.deepEqual(parse(mainFile(repo, FILE)), main, fail('主线内容和预期不一致'));
    for (let s = 0; s < PEOPLE; s++) assert.deepEqual(fileOf(s)[s], mine[s], fail(`${ws[s].name} 自己的改动丢了`));
  };

  const ops = {
    edit(s) {
      const j = pick(SLOTS);
      const v = fileOf(s);
      v[s][j] = String(++counter);
      mine[s][j] = v[s][j];
      fs.writeFileSync(ws[s].abs(FILE), render(v));
      trace.push(`${ws[s].name} 把自己的第 ${j} 行改成 ${counter}`);
    },
    commit(s) {
      const r = ws[s].commit({ message: `改动 ${counter}` });
      trace.push(`${ws[s].name} commit → ${r.kind}`);
      if (lead && s !== 0) {
        assert.ok(['queued', 'nothing'].includes(r.kind), fail(`子 session 提交得到 ${JSON.stringify(r)}`));
        if (r.kind === 'queued') { queued[s] = [...mine[s]]; pend[s] = true; }
      } else {
        assert.ok(['landed', 'nothing'].includes(r.kind), fail(`提交得到 ${JSON.stringify(r)}`));
        if (r.kind === 'landed') {
          main[s] = [...mine[s]];
          assert.deepEqual(fileOf(s), main, fail('提交进主线之后，自己的目录应该和主线一样'));
        }
      }
    },
    sync(s) {
      const r = ws[s].sync();
      trace.push(`${ws[s].name} sync`);
      assert.deepEqual(r.conflicts, [], fail('同步出现了冲突'));
      const v = fileOf(s);
      for (let t = 0; t < PEOPLE; t++) {
        assert.deepEqual(v[t], t === s ? mine[s] : main[t], fail(`${ws[s].name} 同步后，第 ${t} 个人的行不对`));
      }
    },
    merge(all = false) {
      const only = all || pick(2) === 0 ? undefined : ws[1 + pick(PEOPLE - 1)].name;
      const r = ws[0].merge({ from: only });
      trace.push(`main merge${only ? ` 只合 ${only}` : ''} → 合了 ${r.merged.map((m) => m.ws).join('、') || '无'}`);
      assert.deepEqual(r.conflicts, [], fail('合并出现了冲突'));
      assert.deepEqual(r.blocked, [], fail('合并被挡住了'));
      for (const m of r.merged) {
        const s = ws.findIndex((w) => w.name === m.ws);
        assert.ok(pend[s], fail(`合并了 ${m.ws}，但它没有排着的提交`));
        main[s] = [...queued[s]];
        pend[s] = false;
      }
    },
    // 主 session 先把某个 session 排着的改动拿到自己目录里，再提交：算合过了，不再排着
    adopt() {
      const x = 1 + pick(PEOPLE - 1);
      const name = ws[x].name;
      if (!repo.git.tip(`refs/mg/ws/${name}`)) {
        // 从没提交过的 session：没什么可拿的，说清楚
        assert.throws(() => ws[0].sync({ from: name }), /没有排着的提交/);
        trace.push(`main sync from ${name} → 它从没提交过`);
        return;
      }
      const r = ws[0].sync({ from: name });
      trace.push(`main sync from ${name} → 更新 ${r.updated.length}，合并 ${r.merged.length}`);
      assert.deepEqual(r.conflicts, [], fail('从别的 session 拿改动出现了冲突'));
      if (pend[x]) assert.deepEqual(fileOf(0)[x], queued[x], fail(`main 拿了 ${name} 的改动，它那几行应该是排着的值`));
      const c = ws[0].commit({ message: `采用 ${name}` });
      trace.push(`main commit → ${c.kind}`);
      assert.ok(['landed', 'nothing'].includes(c.kind), fail(`main 提交得到 ${JSON.stringify(c)}`));
      if (c.kind === 'landed') {
        main[0] = [...mine[0]];
        if (pend[x]) main[x] = [...queued[x]];
      }
      pend[x] = false;
      assert.deepEqual(repo.pendingList({ ws: name }), [], fail(`采用之后 ${name} 不该还排着`));
    },
    // 主 session 放弃某个 session 排着的提交：主线不变，那个 session 的改动还在它自己的目录里
    drop() {
      const x = 1 + pick(PEOPLE - 1);
      const name = ws[x].name;
      const r = ws[0].merge({ from: name, drop: true });
      trace.push(`main drop ${name} → ${r.dropped.length}`);
      assert.equal(r.dropped.length, pend[x] ? 1 : 0, fail(`放弃 ${name} 的结果和它有没有排着的提交对不上`));
      pend[x] = false;
      assert.deepEqual(repo.pendingList({ ws: name }), [], fail(`放弃之后 ${name} 不该还排着`));
    },
  };

  for (let i = 0; i < STEPS; i++) {
    const s = pick(PEOPLE);
    const dice = pick(10);
    if (dice < 5) ops.edit(s);
    else if (dice < 7) ops.commit(s);
    else if (dice < 8 || !lead) ops.sync(s);
    else if (dice < 9) ops.merge();
    else [ops.merge, ops.adopt, ops.drop][pick(3)]();
    check();
  }
  // 收尾：所有人提交，主 session 全部合掉，所有人同步，最后大家应该完全一致
  for (let s = 0; s < PEOPLE; s++) ops.commit(s);
  if (lead) ops.merge(true);
  for (let s = 0; s < PEOPLE; s++) ops.sync(s);
  check();
  assert.deepEqual(main, mine, fail('收尾之后主线应该包含所有人的最新值'));
  for (let s = 0; s < PEOPLE; s++) assert.deepEqual(fileOf(s), main, fail(`收尾之后 ${ws[s].name} 的目录应该和主线一样`));
}

for (let seed = 1; seed <= SEEDS; seed++) {
  test(`随机序列（没有主 session）种子 ${seed}`, () => harness(seed, false));
  test(`随机序列（有主 session）种子 ${seed}`, () => harness(seed, true));
}
