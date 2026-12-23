'use strict';

const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const { version, displayName } = require('../package.json');
const [, , action, requestedBase] = process.argv;
const [base, revision] = version.split('-PR.');
const validBase = /^(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2}$/;

if (!validBase.test(base) || !/^[1-9]\d*$/.test(revision) || version !== `${base}-PR.${revision}`
    || !displayName.includes(version)) {
  throw new Error('版本号须为 上游版本-PR.本地序号，且与 displayName 一致');
}
const lock = require('../package-lock.json');
if (lock.version !== version || lock.packages[''].version !== version) {
  throw new Error('安装版本须与 package-lock.json 一致');
}

if (action === 'bump') {
  const upstream = requestedBase ?? base;
  if (!validBase.test(upstream)) { throw new Error('请指定三段上游版本，例如 2.1.2'); }
  const next = `${upstream}-PR.${upstream === base ? BigInt(revision) + 1n : 1}`;
  lock.version = lock.packages[''].version = next;
  fs.writeFileSync(path.join(root, 'package-lock.json'), JSON.stringify(lock, null, 2) + '\n');
  for (const doc of ['package.json', 'README.md', 'docs/USER_GUIDE.md']) {
    const filename = path.join(root, doc);
    fs.writeFileSync(filename, fs.readFileSync(filename, 'utf8').replaceAll(version, next));
  }
  console.log(`${version} → ${next}`);
} else if (action === 'check') {
  fs.mkdirSync(path.join(root, 'dist-vsix'), {recursive: true});
} else {
  throw new Error('用法：npm run version:local [-- 上游版本]');
}
