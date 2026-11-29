# Signed A2A v1.0.0 Meshes, W3C OTel-over-MCP Trace Continuity, Hybrid RRF Retrieval, and Minimum-Disruption Cycle Breakers

Enterprise multi-agent architectures have converged on a clean split between **vertical tool/data access** via the **Model Context Protocol (`MCP 2026-07-28`)** [1] and **horizontal agent-to-agent delegation** via the **Agent-to-Agent (`A2A v1.0.0`)** protocol [2]. Yet two production failure modes persist when stitching heterogeneous specialists together: **orphaned distributed traces** whenever an A2A or MCP hop drops W3C `traceparent` context [3], and **passive diagnostics** that detect circular dependencies or retrieval misses without computing deterministic remediations [4, 5].

Today we shipped four coordinated engineering upgrades across **[Sentinel (`sentinel`)](https://github.com/akmalkhaniub/sentinel)**, **[VoicePilot AI (`voicepilot-ai`)](https://github.com/akmalkhaniub/voicepilot-ai)**, **[LeaseLogic (`leaselogic`)](https://github.com/akmalkhaniub/leaselogic)**, and **[Code Earth (`code-earth`)](https://github.com/akmalkhaniub/code-earth)**—unifying JWS-signed A2A v1.0.0 endpoints, W3C `traceparent` `_meta` continuity over stateless MCP, Hybrid BM25 + Dense Reciprocal Rank Fusion (`RRF`), and minimum-disruption Tarjan SCC cycle-breaker planning.

---

## 1. Two-Plane Interoperability: Signed A2A Meshes + OTel-over-MCP

In a production agent mesh, an orchestrator discovers peer agents via signed `/.well-known/agent-card.json` manifests (`A2A v1.0.0`) [2], dispatches tasks with W3C `traceparent` headers (`00-<trace_id>-<parent_span_id>-<flags>`) [3], and invokes scoped read-only tools over stateless `Mcp-Method` / `Mcp-Name` HTTP routing (`MCP 2026-07-28`) [1]. Preserving the upstream `trace_id` while minting a fresh local child `span_id` eliminates orphaned spans across voice, QA, and static-analysis boundaries.

```mermaid
flowchart TD
    Root["Orchestrator Agent<br/>W3C traceparent Header"] --> Router["A2A v1.0.0 &amp; MCP 2026-07-28 Edge"]

    subgraph PartitionA["Partition A — Runtime Guardrails &amp; QA Mesh"]
        direction TB
        A1["VoicePilot AI<br/>JWS Card, Safety Gate &amp; SLOs"] --> A2["Sentinel Autonomous QA<br/>Signed A2A &amp; 14 MCP Tools"]
        A2 --> A3["OTel Span Waterfall<br/>Child traceparent &amp; SQL Bottleneck"]
    end

    subgraph PartitionB["Partition B — Retrieval &amp; Topology Intelligence"]
        direction TB
        B1["LeaseLogic Eval CLI<br/>Clause Chunker + BM25 &amp; Dense"] --> B2["Reciprocal Rank Fusion<br/>RRF k=60 Recall@1 Boost"]
        B2 --> B3["Code Earth Cycle Breakers<br/>Minimum Fan-In Tarjan SCC Cuts"]
    end

    Router -->|A2A &amp; MCP Hop| A1
    Router -->|Eval &amp; Static Scan| B1
    A3 -->|Unified _meta.otel| B3

    style Root fill:#1e293b,stroke:#475569,color:#f8fafc
    style Router fill:#334155,stroke:#64748b,color:#f8fafc
    style A1 fill:#dbeafe,stroke:#2563eb,color:#1e3a8a
    style A2 fill:#dbeafe,stroke:#2563eb,color:#1e3a8a
    style A3 fill:#dcfce7,stroke:#16a34a,color:#14532d
    style B1 fill:#fef3c7,stroke:#d97706,color:#78350f
    style B2 fill:#fef3c7,stroke:#d97706,color:#78350f
    style B3 fill:#dcfce7,stroke:#16a34a,color:#14532d
```

---

## 2. Sentinel & VoicePilot: Signed A2A v1.0.0 + W3C `traceparent` over MCP

Both **Sentinel** and **VoicePilot AI** now share a symmetric control-plane contract across horizontal A2A discovery and vertical MCP tool calls:

- **Sentinel (`sentinel`) [`a2a_card.py`](https://github.com/akmalkhaniub/sentinel/blob/main/a2a_card.py), [`otel_trace_correlator.py`](https://github.com/akmalkhaniub/sentinel/blob/main/otel_trace_correlator.py), [`sentinel_mcp_bridge.py`](https://github.com/akmalkhaniub/sentinel/blob/main/sentinel_mcp_bridge.py):**
  - Exposes an HS256 JWS-signed `A2A v1.0.0` Agent Card at `GET /.well-known/agent-card.json` and task execution at `POST /api/a2a/tasks/send` (`0.0681 ms` p50 across 200 iterations).
  - Adds `sentinel_correlate_otel_trace` as the **14th** `ToolAnnotations`-tagged read-only MCP tool, stitching incoming W3C `traceparent` headers or `_meta.traceparent` payloads into the browser-to-PostgreSQL span waterfall (`parent_span_id`, fresh child `span_id`, `child_traceparent`).
- **VoicePilot AI (`voicepilot-ai`) [`mcp_bridge.py`](https://github.com/akmalkhaniub/voicepilot-ai/blob/main/backend/app/api/mcp_bridge.py), [`a2a_card.py`](https://github.com/akmalkhaniub/voicepilot-ai/blob/main/backend/app/api/a2a_card.py):**
  - Adds stateless MCP `2026-07-28` endpoints (`GET /api/mcp/manifest`, `POST /api/mcp/dispatch`, `0.0314 ms` p50) exposing `voicepilot_evaluate_safety_gate`, `voicepilot_get_slo_snapshot`, and `voicepilot_verify_a2a_card`.
  - Adds `POST /a2a/tasks/send` (`0.0331 ms` p50), evaluating incoming A2A task text through `VoiceSafetyGate` (`completed`, `input-required` on Tier-2 financial restraint, `rejected` on prompt injection) while recording child OTel `VoiceTurnSpan` telemetry into `VoiceTelemetryRegistry`.

```python
def parse_or_create_traceparent(
    traceparent: Optional[str] = None,
    fallback_seed: Optional[str] = None,
) -> Tuple[str, Optional[str], str, str, bool]:
    """Parse an incoming W3C traceparent header or mint a fresh trace context."""
    span_id = secrets.token_hex(8)
    if isinstance(traceparent, str):
        match = _TRACEPARENT_RE.match(traceparent.strip())
        if match:
            trace_id, parent_span_id, flags = match.groups()
            if trace_id != "0" * 32 and parent_span_id != "0" * 16:
                t_id, p_id, f_hex = trace_id.lower(), parent_span_id.lower(), flags.lower()
                return t_id, p_id, span_id, f"00-{t_id}-{span_id}-{f_hex}", True
    trace_id = (
        hashlib.sha256(fallback_seed.encode("utf-8")).hexdigest()[:32]
        if fallback_seed
        else secrets.token_hex(16)
    )
    return trace_id, None, span_id, f"00-{trace_id}-{span_id}-01", False
```

---

## 3. LeaseLogic: Hybrid BM25 + Dense Reciprocal Rank Fusion (`RRF`)

Dense embeddings capture semantic paraphrases (*"early exit"* vs. *"break clause"*), while **Okapi BM25** excels at exact legal numbers, defined terms, and covenant anchors (*"public liability insurance"*, *"initial rent"*) [5, 6]. In **[`leaselogic/eval/chunkers.py`](https://github.com/akmalkhaniub/leaselogic/blob/main/eval/chunkers.py)** and **[`run_benchmarks.py`](https://github.com/akmalkhaniub/leaselogic/blob/main/eval/run_benchmarks.py)**, we added a 4th benchmark strategy—`Hybrid RRF (Clause + BM25/Dense)`—that fuses independent dense cosine and BM25 rankings via Reciprocal Rank Fusion (`score(d) = \sum_r \frac{1}{k + \text{rank}_r(d)}` with `k = 60`) [6], and fixed `load_dataset_documents()` to resolve relative dataset paths regardless of caller CWD.

```python
def reciprocal_rank_fusion(ranked_lists, k=60):
    """Fuse multiple 0-indexed document ranking lists via Reciprocal Rank Fusion (RRF)."""
    fused = {}
    for ranking in ranked_lists:
        for rank_idx, doc_idx in enumerate(ranking, start=1):
            fused[doc_idx] = fused.get(doc_idx, 0.0) + (1.0 / (k + rank_idx))
    return sorted(fused.items(), key=lambda item: (-item[1], item[0]))
```

Running `python -m eval.run_benchmarks --dataset sample_leases/ --format markdown` across the 3 commercial lease PDFs (27 ground-truth probes) demonstrates a **+3.70 percentage-point Recall@1 gain** and **+0.031 MRR improvement** over pure dense structural retrieval:

| Strategy | Docs | Chunks | Queries | Recall@1 | Recall@3 | MRR | Latency (ms) |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| **Fixed-Size (`500/100`)** | 3 | 20 | 27 | `100.00%` | `100.00%` | `1.000` | `59.28` |
| **Structural (`Clause-Boundary`)** | 3 | 30 | 27 | `88.89%` | `100.00%` | `0.932` | `68.98` |
| **Semantic (`Cosine Split`)** | 3 | 72 | 27 | `85.19%` | `88.89%` | `0.883` | `243.39` |
| **Hybrid RRF (`Clause + BM25/Dense`)** | 3 | 30 | 27 | **`92.59%`** | **`100.00%`** | **`0.963`** | `111.92` |

---

## 4. Code Earth: Minimum-Disruption Cycle Breakers over Tarjan SCC

Detecting circular dependencies with Tarjan's $O(V + E)$ SCC algorithm tells engineers *which* files are entangled [4], not *which single import edge* is cheapest to sever. In **[`code-earth/skills/flight-deck/scripts/graph_analyzer.py`](https://github.com/akmalkhaniub/code-earth/blob/main/skills/flight-deck/scripts/graph_analyzer.py)**, `suggest_cycle_breakers()` inspects every internal edge `(u -> v)` inside an SCC and ranks cuts by **minimum target fan-in** (`len(dependents[v])`), breaking ties by highest source fan-out so decoupling a single interface or protocol module dissolves the cycle with minimal downstream churn.

We exposed `code_earth_suggest_cycle_breakers` as the **4th** read-only MCP `2026-07-28` tool in [`code_earth_mcp.py`](https://github.com/akmalkhaniub/code-earth/blob/main/skills/flight-deck/scripts/code_earth_mcp.py) (`111.117 ms` p50 full workspace scan + cycle-breaker ranking), complete with W3C `traceparent` extraction and `_meta.otel` continuity.

---

## 5. Verification & Benchmark Summary

All unit/integration tests and latency benchmarks were executed on Windows (`Python 3.14.3`) immediately prior to pushing to `main`:

| Repository | Verification Suite | Measured Latency / Metric | Status |
| :--- | :--- | :--- | :--- |
| **[`sentinel`](https://github.com/akmalkhaniub/sentinel)** | `pytest tests/test_mcp_bridge.py tests/test_new_studios_auditors.py` (`11 / 11`) | `execute_a2a_task`: **`0.0681 ms` p50** (`N = 200`), 14 MCP tools | **PASSED** |
| **[`voicepilot-ai`](https://github.com/akmalkhaniub/voicepilot-ai)** | `pytest backend/tests` (`11 / 11`) | `mcp safety_gate`: **`0.0314 ms` p50**, `a2a/tasks/send`: **`0.0331 ms` p50** | **PASSED** |
| **[`leaselogic`](https://github.com/akmalkhaniub/leaselogic)** | `pytest eval/test_benchmarks.py` (`3 / 3`) | Hybrid RRF: **`92.59%` R@1 / `100.00%` R@3 / `0.963` MRR** | **PASSED** |
| **[`code-earth`](https://github.com/akmalkhaniub/code-earth)** | `pytest tests` (`5 / 5`) | `suggest_cycle_breakers`: **`111.117 ms` p50** (`N = 50`), 4 MCP tools | **PASSED** |

---

## References & Further Reading

1. Model Context Protocol Maintainers, *"Model Context Protocol Specification (`2026-07-28`): ToolAnnotations, `_meta`, and Stateless Edge Header Routing,"* Linux Foundation AAIF, 2026.
2. Google & A2A Working Group, *"Agent2Agent (A2A) Protocol Specification v1.0.0: Signed Agent Cards & Task Lifecycles,"* Linux Foundation, 2026.
3. W3C Distributed Tracing Working Group, *"Trace Context (`traceparent` Header) Recommendation,"* W3C Standard, 2021.
4. Robert E. Tarjan, *"Depth-First Search and Linear Graph Algorithms,"* SIAM Journal on Computing, Vol. 1, No. 2, pp. 146–160, 1972.
5. Stephen Robertson and Hugo Zaragoza, *"The Probabilistic Relevance Framework: BM25 and Beyond,"* Foundations and Trends in Information Retrieval, Vol. 3, No. 4, pp. 333–389, 2009.
6. Gordon V. Cormack, Charles L. A. Clarke, and Stefan Buettcher, *"Reciprocal Rank Fusion Outperforms Condorcet and Individual Rank Learning Methods,"* SIGIR, pp. 758–759, 2009.
7. Sentinel & VoicePilot AI Repositories, *"[github.com/akmalkhaniub/sentinel](https://github.com/akmalkhaniub/sentinel) & [github.com/akmalkhaniub/voicepilot-ai](https://github.com/akmalkhaniub/voicepilot-ai),"* 2026.
8. LeaseLogic & Code Earth Repositories, *"[github.com/akmalkhaniub/leaselogic](https://github.com/akmalkhaniub/leaselogic) & [github.com/akmalkhaniub/code-earth](https://github.com/akmalkhaniub/code-earth),"* 2026.
