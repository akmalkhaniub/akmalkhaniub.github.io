#!/usr/bin/env node
import { execSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
console.log('========================================================================');
console.log('SQLite 3.55.0 (SQLITE_LIMIT_CTES) & Autonomous SQL Agent DoS Benchmark');
console.log(`Environment: Python 3.14 + SQLite | ${os.platform()} ${os.arch()} | ${os.cpus()[0].model}`);
console.log('========================================================================');
const out = execSync(`python "${path.join(__dirname, 'bench_sqlite.py')}"`, { encoding: 'utf8' });
console.log(out.trim());
console.log('========================================================================');
