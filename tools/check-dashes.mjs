#!/usr/bin/env node
// Fail on Unicode em dashes or spaced en dashes in tracked text files.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EXTS = new Set([
  '.md', '.mjs', '.js', '.ts', '.mts', '.rs', '.toml', '.json', '.jsonc',
  '.yml', '.yaml', '.html', '.css', '.py', '.sh', '.xml', '.plist', '.txt',
]);

function trackedFiles(root) {
  const out = execFileSync('git', ['ls-files', '-z'], {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  return out.split('\0').filter((rel) => rel.length > 0);
}

function main() {
  const root = process.argv[2] ? path.resolve(process.argv[2]) : DEFAULT_ROOT;
  const hits = [];
  for (const rel of trackedFiles(root)) {
    const base = path.basename(rel);
    if (base === 'check-dashes.mjs') continue;
    if (!EXTS.has(path.extname(base)) && base !== 'NOTICE' && base !== 'LICENSE') continue;
    const full = path.join(root, rel);
    let stat;
    try {
      stat = fs.lstatSync(full);
    } catch (err) {
      if (err && typeof err === 'object' && 'code' in err && err.code === 'ENOENT') {
        continue;
      }
      throw err;
    }
    if (!stat.isFile()) continue;
    const lines = fs.readFileSync(full, 'utf8').split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i] ?? '';
      if (line.includes('\u2014') || line.includes(' \u2013 ')) {
        hits.push(`${rel}:${i + 1}`);
      }
    }
  }
  if (hits.length > 0) {
    process.stderr.write(`Dash check failed: ${hits.join(', ')}\n`);
    return 1;
  }
  process.stdout.write('check-dashes: 0 finding(s)\n');
  return 0;
}

process.exitCode = main();
