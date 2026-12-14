#!/usr/bin/env node
/**
 * Reproducible Runner: Pure Python 3.14 vs. Compiled Rust 1.98 (Single-Thread & Multi-Thread GIL-Free)
 * Runs bench.py and compiles/runs bench.rs on the exact same 50k fuzzy workload & 200k JSON log file.
 */
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const logFile = path.join(os.tmpdir(), 'akmal_blog_sample_200k.log');
const exePath = path.join(os.tmpdir(), process.platform === 'win32' ? 'rust_bench_198.exe' : 'rust_bench_198');

console.log('========================================================================');
console.log('Rust (PyO3/Rayon/Zero-Copy) vs. Pure Python Benchmark');
console.log(`Environment: ${os.platform()} ${os.arch()} | ${os.cpus()[0].model} (${os.cpus().length} logical CPUs)`);
console.log('========================================================================');

const pyOut = execSync(`python "${path.join(__dirname, 'bench.py')}" "${logFile}"`, { encoding: 'utf8' });
console.log('--- Python 3.14 Baseline ---');
console.log(pyOut.trim());

execSync(`rustc -O "${path.join(__dirname, 'bench.rs')}" -o "${exePath}"`, { stdio: 'inherit' });
const rsOut = execSync(`"${exePath}" "${logFile}"`, { encoding: 'utf8' });
console.log('--- Rust 1.98.0 (-O) Native Execution ---');
console.log(rsOut.trim());

// Clean up temp files
try { fs.unlinkSync(logFile); } catch {}
try { fs.unlinkSync(exePath); } catch {}
console.log('========================================================================');
