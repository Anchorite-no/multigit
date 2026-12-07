// 并发测试里的一个子进程，冒充一个 session。
// 用法：node stress-worker.mjs <项目根> <模式> <名字或-> <自己是第几个人> <轮数> <总人数>
import fs from 'node:fs';
import { Repo } from '../lib/core.mjs';
import { slotModel } from './helpers.mjs';

const [root, mode, name, indexStr, roundsStr, peopleStr] = process.argv.slice(2);
const repo = Repo.find(root);

if (mode === 'create') {
  const { ws } = repo.openWorkspace({});
  console.log(JSON.stringify({ name: ws.name }));
  process.exit(0);
}

const index = Number(indexStr);
const rounds = Number(roundsStr);
const { render, parse } = slotModel(Number(peopleStr), 1);
const { ws } = repo.openWorkspace({ name });
const kinds = {};
const bump = (k) => { kinds[k] = (kinds[k] || 0) + 1; };

for (let i = 0; i < rounds; i++) {
  const f = ws.abs('shared.txt');
  const v = parse(fs.readFileSync(f, 'utf8'));
  v[index][0] = `${name}-${i}`;
  fs.writeFileSync(f, render(v));
  fs.writeFileSync(ws.abs(`own-${name}.txt`), `${i}\n`);
  // 第一轮的 own 文件是新文件，要写明；之后它已纳入版本，不写文件名也会提交
  const r = ws.commit({ message: `${name} 第 ${i} 轮`, files: i === 0 ? ['shared.txt', `own-${name}.txt`] : undefined });
  bump(r.kind);
  const expected = mode === 'queue' ? ['queued'] : ['landed'];
  if (!expected.includes(r.kind)) {
    console.error(`${name} 第 ${i} 轮提交得到 ${JSON.stringify(r)}`);
    process.exit(2);
  }
  if (i % 2 === 1) {
    const y = ws.sync();
    if (y.conflicts.length) {
      console.error(`${name} 第 ${i} 轮同步出现冲突 ${JSON.stringify(y.conflicts)}`);
      process.exit(3);
    }
    const mine = parse(fs.readFileSync(f, 'utf8'))[index][0];
    if (mine !== `${name}-${i}`) {
      console.error(`${name} 第 ${i} 轮同步之后自己的行变成了 ${mine}`);
      process.exit(4);
    }
  }
}
console.log(JSON.stringify({ name, kinds }));
