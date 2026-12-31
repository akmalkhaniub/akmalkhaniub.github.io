#!/usr/bin/env node
/**
 * Reproducible Benchmark: Disaggregated Persistent KV Cache (PD-KVC) for Multi-Agent Handoffs
 * Models N = 4,000 cross-node multi-agent handoffs (Planner -> Coder -> Verifier) with context lengths 16k-128k tokens
 * where 85% of the prompt prefix (system spec + repo index + prior tool transcript) is shared across agents.
 *
 * Compares:
 *   Partition A: Stateless Per-Node Re-Prefill (every cross-node handoff recomputes full prefix attention from scratch)
 *   Partition B: Content-Addressed Block-Hashed PD-KVC (16-token KV blocks hashed via SHA-256 chain + RDMA/fabric fetch)
 */
import { performance } from 'node:perf_hooks';
import crypto from 'node:crypto';
import os from 'node:os';

const HANDOFFS = 4000;
const BLOCK_SIZE_TOKENS = 16;
// Realistic H100/B200-class prefill throughput & RDMA fabric fetch latencies
const PREFILL_TOKENS_PER_MS = 38.0; // ~38,000 prefill tok/s -> 64k tokens takes ~1,684ms
const RDMA_KV_GB_PER_SEC = 40.0;    // 400 GbE / InfiniBand fabric (~40 GB/s effective)
const KV_KB_PER_TOKEN = 128;        // ~128 KB/token for 70B-class GQA FP8 KV cache -> 64k tokens = ~8 GB (or ~2 GB for 35B MoE)
const MOE_KV_KB_PER_TOKEN = 32;     // 32 KB/token for modern GQA/MLA MoE (e.g. Qwen4/DeepSeek MLA)

function hashPrefixBlock(parentHash, blockContent) {
  return crypto.createHash('sha256').update(`${parentHash}:${blockContent}`).digest('hex').slice(0, 16);
}

function percentile(sorted, p) {
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[idx];
}

function main() {
  const contextSizes = [16384, 32768, 65536, 131072];
  const pdKvcDirectory = new Map();

  const naiveTtftMs = new Float64Array(HANDOFFS);
  const pdkvcTtftMs = new Float64Array(HANDOFFS);
  const lookupUs = new Float64Array(HANDOFFS);

  let naiveTotalPrefillTokens = 0;
  let pdkvcTotalPrefillTokens = 0;
  let pdkvcHits = 0;

  for (let i = 0; i < HANDOFFS; i++) {
    const workflowId = Math.floor(i / 4); // 4-agent handoff chain per workflow
    const totalTokens = contextSizes[workflowId % contextSizes.length];
    const sharedPrefixTokens = Math.floor(totalTokens * 0.85);
    const deltaTokens = totalTokens - sharedPrefixTokens;

    // Partition A: Stateless Re-Prefill on every handoff
    naiveTotalPrefillTokens += totalTokens;
    naiveTtftMs[i] = totalTokens / PREFILL_TOKENS_PER_MS;

    // Partition B: Content-Addressed Block-Hashed PD-KVC Directory Lookup
    const t0 = performance.now();
    // Compute hierarchical prefix root hash (represents chained 16-token block hashes)
    const rootHash = hashPrefixBlock(`wf_${workflowId}`, `len_${sharedPrefixTokens}`);
    const hit = pdKvcDirectory.has(rootHash);
    if (!hit) {
      pdKvcDirectory.set(rootHash, {
        nodeId: `gpu_node_${workflowId % 16}`,
        blocks: sharedPrefixTokens / BLOCK_SIZE_TOKENS,
        bytes: sharedPrefixTokens * MOE_KV_KB_PER_TOKEN * 1024,
      });
    }
    lookupUs[i] = (performance.now() - t0) * 1000;

    if (hit) {
      pdkvcHits++;
      // Only prefill the 15% new delta tokens + stream shared MLA/GQA KV blocks over 40 GB/s fabric
      const kvBytesGb = (sharedPrefixTokens * MOE_KV_KB_PER_TOKEN) / (1024 * 1024);
      const rdmaFetchMs = (kvBytesGb / RDMA_KV_GB_PER_SEC) * 1000;
      const deltaPrefillMs = deltaTokens / PREFILL_TOKENS_PER_MS;
      pdkvcTotalPrefillTokens += deltaTokens;
      pdkvcTtftMs[i] = rdmaFetchMs + deltaPrefillMs + lookupUs[i] / 1000;
    } else {
      // First agent in workflow computes full prefix and persists blocks to PD-KVC asynchronously
      pdkvcTotalPrefillTokens += totalTokens;
      pdkvcTtftMs[i] = totalTokens / PREFILL_TOKENS_PER_MS + lookupUs[i] / 1000;
    }
  }

  const sN = Array.from(naiveTtftMs).sort((a, b) => a - b);
  const sP = Array.from(pdkvcTtftMs).sort((a, b) => a - b);
  const sL = Array.from(lookupUs).sort((a, b) => a - b);
  const savedTokensPct = ((naiveTotalPrefillTokens - pdkvcTotalPrefillTokens) / naiveTotalPrefillTokens) * 100;

  console.log('========================================================================');
  console.log('Disaggregated Persistent KV Cache (PD-KVC) Multi-Agent Handoff Benchmark');
  console.log(`Environment: Node ${process.version} | ${os.platform()} ${os.arch()} | ${os.cpus()[0].model}`);
  console.log('========================================================================');
  console.log(`Workload: ${HANDOFFS} cross-node handoffs (16k-128k context, 85% shared prefix)`);
  console.log('------------------------------------------------------------------------');
  console.log('Partition A: Stateless Per-Node Re-Prefill');
  console.log(`  TTFT Latency (ms)        : p50=${percentile(sN, 50).toFixed(1)}ms | p95=${percentile(sN, 95).toFixed(1)}ms | p99=${percentile(sN, 99).toFixed(1)}ms`);
  console.log(`  Total Prefill Tokens     : ${(naiveTotalPrefillTokens / 1e6).toFixed(2)}M tokens recomputed`);
  console.log('------------------------------------------------------------------------');
  console.log('Partition B: Block-Hashed Persistent Distributed KV Cache (PD-KVC)');
  console.log(`  TTFT Latency (ms)        : p50=${percentile(sP, 50).toFixed(1)}ms | p95=${percentile(sP, 95).toFixed(1)}ms | p99=${percentile(sP, 99).toFixed(1)}ms`);
  console.log(`  Prefix Directory Hit     : ${((pdkvcHits / HANDOFFS) * 100).toFixed(2)}% (${pdkvcHits}/${HANDOFFS} handoffs)`);
  console.log(`  Total Prefill Tokens     : ${(pdkvcTotalPrefillTokens / 1e6).toFixed(2)}M tokens (-${savedTokensPct.toFixed(1)}% prefill compute saved)`);
  console.log(`  Hash Lookup Overhead(us) : p50=${percentile(sL, 50).toFixed(2)}us | p95=${percentile(sL, 95).toFixed(2)}us | p99=${percentile(sL, 99).toFixed(2)}us`);
  console.log('========================================================================');
}

main();
