#!/usr/bin/env node
// 测试内置图床上传替身：复刻青森国贸 scripts/goofish-publish.mjs upload 的输入输出契约，100% 离线确定性运行。
import { createHash } from 'node:crypto';
import { readFileSync, appendFileSync, lstatSync } from 'node:fs';
import { extname, resolve } from 'node:path';

function main() {
  const [action, ...paths] = process.argv.slice(2);
  if (action !== 'upload') {
    throw new Error(`Unsupported fake goofish-publish action: ${action || '(empty)'}`);
  }
  if (!paths.length) {
    throw new Error('Give image files or folders to upload');
  }
  const hasImgbbKey = Boolean(String(process.env.IMGBB_API_KEY || process.env.VITE_IMGBB_API_KEY || '').trim());
  const targetHost = hasImgbbKey ? 'imgbb' : 'r2';
  const images = paths.map(raw => {
    const full = resolve(raw);
    const st = lstatSync(full, { throwIfNoEntry: false });
    if (!st || st.isSymbolicLink() || !st.isFile() || st.size <= 0) {
      throw new Error(`Invalid image file: ${raw}`);
    }
    const buf = readFileSync(full);
    const hash = createHash('sha256').update(buf).digest('hex').slice(0, 16);
    const ext = (extname(full) || '.jpg').toLowerCase();
    const url = targetHost === 'r2'
      ? `https://file.aomori-inc.com/images/test/${hash}${ext}`
      : `https://imgbb.test/censored/${hash}${ext}`;
    return { source: full, url, host: targetHost, bytes: buf.length };
  });

  if (process.env.FAKE_UPLOAD_LOG) {
    appendFileSync(resolve(process.env.FAKE_UPLOAD_LOG), JSON.stringify({ host: targetHost, count: paths.length, urls: images.map(i => i.url) }) + '\n', 'utf8');
  }
  process.stdout.write(JSON.stringify({ ok: true, images, urls: images.map(i => i.url) }, null, 2) + '\n');
}

try {
  main();
} catch (err) {
  process.stdout.write(JSON.stringify({ ok: false, error: err.message }, null, 2) + '\n');
  process.exitCode = 1;
}
