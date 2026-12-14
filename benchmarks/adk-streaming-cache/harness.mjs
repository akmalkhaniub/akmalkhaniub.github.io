#!/usr/bin/env node
/**
 * Reproducible Benchmark: Google ADK Study Studio Session Reuse, Recursive Model Patching & SHA-256 Audio Cache
 * Compares:
 *   Partition A: Cold Per-Turn ADK Bootstrap + Uncached Script/TTS Synthesis (re-instantiates runner & audio every turn)
 *   Partition B: StudyRunnerService Warm ActiveSession Map + Cycle-Safe Recursive Model Patching + SHA-256 .audio_cache
 *
 * Workload: N = 10,000 developer requests across 120 cataloged ADK samples following a Zipfian popularity distribution
 *           (top 20% samples attract ~80% of traffic), including cyclic sub-agent graphs.
 */
import { performance } from 'node:perf_hooks';
import crypto from 'node:crypto';
import os from 'node:os';

const REQUESTS = 10000;
const CATALOG_SIZE = 120;
const WARMUP = 500;

// Realistic external service latencies & unit costs (Gemini 3.1 Flash-Lite + edge-tts synthesis)
const COLD_MODULE_IMPORT_MS = 18.5;
const LLM_SCRIPT_GEN_MS = 420.0;
const EDGE_TTS_SYNTH_MS = 1150.0;
const COST_PER_SYNTH_USD = 0.0014; // script gen + TTS compute

function buildSampleAgentGraph(sampleId) {
  const leafA = { id: `${sampleId}_leafA`, model: 'gemini-2.0-flash', sub_agents: [] };
  const leafB = { id: `${sampleId}_leafB`, model: '', sub_agents: [] };
  const root = { id: `${sampleId}_root`, model: 'gemini-2.5-flash', sub_agents: [leafA, leafB] };
  // Intentional back-edge cycle (orchestrator <-> critic handoff) to test cycle safety
  leafB.sub_agents.push(root);
  return { root_agent: root };
}

function patchAgentModelsCycleSafe(obj, targetModel, visited = new Set()) {
  if (!obj || typeof obj !== 'object') return 0;
  if (visited.has(obj)) return 0;
  visited.add(obj);

  let patched = 0;
  if ('model' in obj) {
    const cur = obj.model;
    if (!cur || (typeof cur === 'string' && (cur.includes('2.5') || cur.includes('2.0')))) {
      obj.model = targetModel;
      patched++;
    }
  }
  if (Array.isArray(obj.sub_agents)) {
    for (let i = 0; i < obj.sub_agents.length; i++) {
      patched += patchAgentModelsCycleSafe(obj.sub_agents[i], targetModel, visited);
    }
  }
  if (obj.root_agent) {
    patched += patchAgentModelsCycleSafe(obj.root_agent, targetModel, visited);
  }
  return patched;
}

function sha256CacheKey(sampleId) {
  return crypto.createHash('sha256').update(sampleId, 'utf8').digest('hex').slice(0, 16);
}

function buildZipfWorkload() {
  // Deterministic power-law distribution over 120 ADK samples
  const weights = [];
  let sum = 0;
  for (let k = 1; k <= CATALOG_SIZE; k++) {
    const w = 1 / Math.pow(k, 1.05);
    weights.push(w);
    sum += w;
  }
  const cdf = [];
  let acc = 0;
  for (let k = 0; k < CATALOG_SIZE; k++) {
    acc += weights[k] / sum;
    cdf.push(acc);
  }

  let seed = 424242;
  const nextRand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296;
  };

  const requests = [];
  for (let i = 0; i < REQUESTS; i++) {
    const u = nextRand();
    let idx = 0;
    while (idx < CATALOG_SIZE - 1 && cdf[idx] < u) idx++;
    requests.push({
      sampleId: `adk_sample_${String(idx + 1).padStart(3, '0')}`,
      isSandboxOverride: i % 250 === 0, // 0.4% live sandbox code edits invalidating session
    });
  }
  return requests;
}

function percentile(sorted, p) {
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[idx];
}

function main() {
  const requests = buildZipfWorkload();

  // Warmup
  const warmCache = new Map();
  for (let i = 0; i < WARMUP; i++) {
    const key = sha256CacheKey(requests[i].sampleId);
    if (!warmCache.has(key)) {
      const g = buildSampleAgentGraph(requests[i].sampleId);
      patchAgentModelsCycleSafe(g, 'gemini-3.1-flash-lite');
      warmCache.set(key, { audioUrl: `/api/v1/audio/${key}.mp3` });
    }
  }

  // Partition A: Cold Per-Turn Re-Import + Uncached Script/TTS
  const coldLocalUs = new Float64Array(REQUESTS);
  const coldEndToEndMs = new Float64Array(REQUESTS);
  let coldTotalCost = 0;

  for (let i = 0; i < REQUESTS; i++) {
    const req = requests[i];
    const t0 = performance.now();
    const graph = buildSampleAgentGraph(req.sampleId);
    patchAgentModelsCycleSafe(graph, 'gemini-3.1-flash-lite');
    const localUs = (performance.now() - t0) * 1000;

    coldLocalUs[i] = localUs;
    coldEndToEndMs[i] = COLD_MODULE_IMPORT_MS + LLM_SCRIPT_GEN_MS + EDGE_TTS_SYNTH_MS + localUs / 1000;
    coldTotalCost += COST_PER_SYNTH_USD;
  }

  // Partition B: StudyRunnerService Warm Session Map + SHA-256 .audio_cache
  const activeSessions = new Map();
  const audioCache = new Map();
  const warmLocalUs = new Float64Array(REQUESTS);
  const warmEndToEndMs = new Float64Array(REQUESTS);
  let sessionHits = 0;
  let audioHits = 0;
  let warmTotalCost = 0;

  for (let i = 0; i < REQUESTS; i++) {
    const req = requests[i];
    const t0 = performance.now();

    if (req.isSandboxOverride) {
      activeSessions.delete(req.sampleId);
    }

    let extraIoMs = 0;
    if (activeSessions.has(req.sampleId)) {
      sessionHits++;
    } else {
      const graph = buildSampleAgentGraph(req.sampleId);
      patchAgentModelsCycleSafe(graph, 'gemini-3.1-flash-lite');
      activeSessions.set(req.sampleId, { graph, sessionId: `sess_${i}` });
      extraIoMs += COLD_MODULE_IMPORT_MS;
    }

    const key = sha256CacheKey(req.sampleId);
    if (audioCache.has(key)) {
      audioHits++;
    } else {
      audioCache.set(key, { audioUrl: `/api/v1/audio/${key}.mp3`, cached: true });
      extraIoMs += LLM_SCRIPT_GEN_MS + EDGE_TTS_SYNTH_MS;
      warmTotalCost += COST_PER_SYNTH_USD;
    }

    const localUs = (performance.now() - t0) * 1000;
    warmLocalUs[i] = localUs;
    warmEndToEndMs[i] = extraIoMs + localUs / 1000;
  }

  const sColdLocal = Array.from(coldLocalUs).sort((a, b) => a - b);
  const sWarmLocal = Array.from(warmLocalUs).sort((a, b) => a - b);
  const sColdE2E = Array.from(coldEndToEndMs).sort((a, b) => a - b);
  const sWarmE2E = Array.from(warmEndToEndMs).sort((a, b) => a - b);

  console.log('========================================================================');
  console.log('Google ADK Study Studio Session Reuse & SHA-256 Audio Cache Benchmark (N=10,000)');
  console.log(`Environment: Node ${process.version} | ${os.platform()} ${os.arch()} | ${os.cpus()[0].model}`);
  console.log('========================================================================');
  console.log('Partition A: Cold Per-Turn Runner Bootstrap + Uncached Audio Synthesis');
  console.log(`  Local Dispatch (us)     : p50=${percentile(sColdLocal, 50).toFixed(2)}us | p95=${percentile(sColdLocal, 95).toFixed(2)}us | p99=${percentile(sColdLocal, 99).toFixed(2)}us`);
  console.log(`  End-to-End Turn (ms)    : p50=${percentile(sColdE2E, 50).toFixed(2)}ms | p95=${percentile(sColdE2E, 95).toFixed(2)}ms | p99=${percentile(sColdE2E, 99).toFixed(2)}ms`);
  console.log(`  Total TTS/Script Cost   : $${coldTotalCost.toFixed(2)}`);
  console.log('------------------------------------------------------------------------');
  console.log('Partition B: Warm ActiveSession Pool + SHA-256 .audio_cache');
  console.log(`  Local Dispatch (us)     : p50=${percentile(sWarmLocal, 50).toFixed(2)}us | p95=${percentile(sWarmLocal, 95).toFixed(2)}us | p99=${percentile(sWarmLocal, 99).toFixed(2)}us`);
  console.log(`  End-to-End Turn (ms)    : p50=${percentile(sWarmE2E, 50).toFixed(3)}ms | p95=${percentile(sWarmE2E, 95).toFixed(3)}ms | p99=${percentile(sWarmE2E, 99).toFixed(2)}ms`);
  console.log(`  Session Reuse Hit Rate  : ${((sessionHits / REQUESTS) * 100).toFixed(2)}% (${sessionHits}/${REQUESTS})`);
  console.log(`  Audio Cache Hit Rate    : ${((audioHits / REQUESTS) * 100).toFixed(2)}% (${audioHits}/${REQUESTS})`);
  console.log(`  Total TTS/Script Cost   : $${warmTotalCost.toFixed(2)} (-${(((coldTotalCost - warmTotalCost) / coldTotalCost) * 100).toFixed(2)}% spend reduction)`);
  console.log('========================================================================');
}

main();
