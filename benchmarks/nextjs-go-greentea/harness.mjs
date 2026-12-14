#!/usr/bin/env node
/**
 * Reproducible Benchmark:
 *   Part 1: Go 1.26.3 Legacy Mark GC (GOEXPERIMENT=nogreenteagc) vs. Default Green Tea Page-Level GC
 *   Part 2: Node.js v24 HTTP BFF Route (route.ts) vs. Native Go 1.26.3 HTTP Route (Next.js 16.5 route.go)
 *           under N = 4,000 concurrent JSON + SHA-256 BFF requests (concurrency = 32).
 */
import { execSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const goMain = path.join(__dirname, 'main.go');
const binLegacy = path.join(os.tmpdir(), process.platform === 'win32' ? 'go_bench_legacy.exe' : 'go_bench_legacy');
const binGreenTea = path.join(os.tmpdir(), process.platform === 'win32' ? 'go_bench_greentea.exe' : 'go_bench_greentea');

function percentile(sorted, p) {
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[idx];
}

function startNodeBffServer(port) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      if (req.url !== '/api/bff/order') {
        res.writeHead(404);
        res.end();
        return;
      }
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        const parsed = JSON.parse(body);
        let sum = 0;
        for (let i = 0; i < parsed.items.length; i++) sum += parsed.items[i];
        const digest = crypto
          .createHash('sha256')
          .update(`${parsed.tenant_id}:${parsed.order_id}:${sum}`)
          .digest('hex')
          .slice(0, 16);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ order_id: parsed.order_id, total: sum, digest, runtime: 'node-route.ts' }));
      });
    });
    server.listen(port, '127.0.0.1', () => resolve(server));
  });
}

async function runHttpLoad(port, totalReqs, concurrency) {
  const payload = JSON.stringify({
    tenant_id: 'tnt_acme_01',
    order_id: 'ord_987654',
    items: [1250, 4900, 820, 1995, 3400, 610, 4500, 990],
  });
  const agent = new http.Agent({ keepAlive: true, maxSockets: concurrency });
  const latenciesMs = [];
  let completed = 0;

  const worker = () =>
    new Promise((resolve) => {
      const next = () => {
        if (completed >= totalReqs) {
          resolve();
          return;
        }
        completed++;
        const t0 = performance.now();
        const req = http.request(
          {
            hostname: '127.0.0.1',
            port,
            path: '/api/bff/order',
            method: 'POST',
            agent,
            headers: {
              'Content-Type': 'application/json',
              'Content-Length': Buffer.byteLength(payload),
            },
          },
          (res) => {
            res.resume();
            res.on('end', () => {
              latenciesMs.push(performance.now() - t0);
              next();
            });
          }
        );
        req.on('error', () => next());
        req.write(payload);
        req.end();
      };
      next();
    });

  const tStart = performance.now();
  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  const elapsedSec = (performance.now() - tStart) / 1000;
  agent.destroy();

  latenciesMs.sort((a, b) => a - b);
  return {
    rps: latenciesMs.length / elapsedSec,
    p50: percentile(latenciesMs, 50),
    p95: percentile(latenciesMs, 95),
    p99: percentile(latenciesMs, 99),
  };
}

async function main() {
  console.log('========================================================================');
  console.log('Go 1.26 Green Tea GC & Next.js 16.5 route.go vs. route.ts Benchmark');
  console.log(`Environment: Node ${process.version} | ${os.platform()} ${os.arch()} | ${os.cpus()[0].model}`);
  console.log('========================================================================');

  // Part 1: Compile & Run Go 1.26 Legacy GC vs Green Tea GC
  execSync(`go build -o "${binLegacy}" "${goMain}"`, { env: { ...process.env, GOEXPERIMENT: 'nogreenteagc' }, stdio: 'inherit' });
  execSync(`go build -o "${binGreenTea}" "${goMain}"`, { env: { ...process.env, GOEXPERIMENT: 'greenteagc' }, stdio: 'inherit' });

  const legacyGcOut = execSync(`"${binLegacy}" -mode=gc`, { encoding: 'utf8' }).trim();
  const greenTeaGcOut = execSync(`"${binGreenTea}" -mode=gc`, { encoding: 'utf8' }).trim();
  console.log('--- Part 1: Go 1.26.3 Dense Pointer-Tree GC Workload ---');
  console.log(`  Legacy GC (nogreenteagc) : ${legacyGcOut}`);
  console.log(`  Green Tea GC (default)   : ${greenTeaGcOut}`);

  // Part 2: Concurrent HTTP BFF Load Test (N = 4,000 requests, concurrency = 32)
  const NODE_PORT = 18081;
  const GO_PORT = 18082;
  const nodeSrv = await startNodeBffServer(NODE_PORT);
  const goProc = spawn(binGreenTea, ['-mode=server', `-addr=127.0.0.1:${GO_PORT}`], { stdio: 'ignore' });
  await new Promise((r) => setTimeout(r, 400));

  // Warmup
  await runHttpLoad(NODE_PORT, 300, 16);
  await runHttpLoad(GO_PORT, 300, 16);

  const nodeRes = await runHttpLoad(NODE_PORT, 4000, 32);
  const goRes = await runHttpLoad(GO_PORT, 4000, 32);

  nodeSrv.close();
  goProc.kill();

  console.log('--- Part 2: Localhost BFF HTTP JSON+SHA256 Route (N=4,000, C=32) ---');
  console.log(`  Node.js route.ts : ${nodeRes.rps.toFixed(0)} req/s | p50=${nodeRes.p50.toFixed(2)}ms | p95=${nodeRes.p95.toFixed(2)}ms | p99=${nodeRes.p99.toFixed(2)}ms`);
  console.log(`  Go 1.26 route.go : ${goRes.rps.toFixed(0)} req/s | p50=${goRes.p50.toFixed(2)}ms | p95=${goRes.p95.toFixed(2)}ms | p99=${goRes.p99.toFixed(2)}ms`);
  console.log(`  Throughput Gain  : ${(goRes.rps / nodeRes.rps).toFixed(2)}x | p99 Delta: ${(((nodeRes.p99 - goRes.p99) / nodeRes.p99) * 100).toFixed(1)}%`);
  console.log('========================================================================');
}

main();
