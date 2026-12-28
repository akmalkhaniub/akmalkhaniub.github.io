#!/usr/bin/env node
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const exePath = path.join(os.tmpdir(), process.platform === 'win32' ? 'rust_checked_parser.exe' : 'rust_checked_parser');

console.log('========================================================================');
console.log('Memory-Safe Checked Parser vs. Unchecked C-Style Underflow (N = 200,000)');
console.log(`Environment: rustc 1.98.0 (-O) | ${os.platform()} ${os.arch()} | ${os.cpus()[0].model}`);
console.log('========================================================================');

execSync(`rustc -O "${path.join(__dirname, 'bench.rs')}" -o "${exePath}"`, { stdio: 'inherit' });
const out = execSync(`"${exePath}"`, { encoding: 'utf8' });
console.log(out.trim());
try { fs.unlinkSync(exePath); } catch {}
console.log('========================================================================');
