// 测试共用的小工具。放在 test 目录之外，免得被测试运行器当成测试文件。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Repo } from '../lib/core.mjs';

export const TEN = Array.from({ length: 10 }, (_, i) => `line${i + 1}\n`).join('');
export const edit = (text, n, to) => text.replace(`line${n}\n`, `${to}\n`);

export function tmpRoot(prefix = 'mg-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function writeTree(root, files) {
  for (const [p, c] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, p)), { recursive: true });
    fs.writeFileSync(path.join(root, p), c);
  }
}

export function project(files, opts) {
  const root = tmpRoot();
  writeTree(root, files);
  const { repo } = Repo.init(root, opts);
  return { root, repo };
}

export const open = (repo, name, role, unit) => repo.openWorkspace({ name, role, unit }).ws;
export const read = (ws, rel) => fs.readFileSync(ws.abs(rel), 'utf8');
export const exists = (ws, rel) => fs.existsSync(ws.abs(rel));
export const write = (ws, rel, c) => {
  fs.mkdirSync(path.dirname(ws.abs(rel)), { recursive: true });
  fs.writeFileSync(ws.abs(rel), c);
};
export const mainBuf = (repo, p) => {
  const e = repo.git.lsTree(repo.tip(), [p]).get(p);
  return e ? repo.git.catBlob(e.blob) : null;
};
export const mainFile = (repo, p) => {
  const b = mainBuf(repo, p);
  return b === null ? null : b.toString('utf8');
};
export const ver = (repo) => repo.version(repo.tip());

// 可复现的随机数
export function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// 「每人只改自己的几行」的文件模型。几个人的行之间隔着固定内容，所以永远不该冲突，
// 任何时刻主线上应该是什么、每个人的目录里应该是什么，都能算出来。
export function slotModel(people, slots) {
  const zero = () => Array.from({ length: people }, () => Array(slots).fill('0'));
  const render = (v) => `${v.flatMap((row, s) => row.flatMap((val, j) => [`slot ${s}.${j} = ${val}`, '#', '#', '#'])).join('\n')}\n`;
  const parse = (text) => {
    const v = Array.from({ length: people }, () => Array(slots).fill(null));
    for (const l of text.split('\n')) {
      const m = /^slot (\d+)\.(\d+) = (.*)$/.exec(l);
      if (m) v[Number(m[1])][Number(m[2])] = m[3];
    }
    return v;
  };
  return { zero, render, parse };
}
