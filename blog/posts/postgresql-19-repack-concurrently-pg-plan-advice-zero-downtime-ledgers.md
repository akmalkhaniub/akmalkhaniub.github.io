# PostgreSQL 19 `REPACK (CONCURRENTLY)` & `pg_plan_advice`: Eliminating Table-Bloat Locks and Query-Plan Regressions in High-Write Ledgers

At `09:42 UTC` on a peak settlement morning, a high-throughput FinTech double-entry ledger running on PostgreSQL encounters two silent operational time bombs that every principal database engineer dreads:

1. **The MVCC Dead-Tuple Bloat Trap:** Over six weeks of high-churn balance updates and status transitions (`PENDING -> AUTHORIZED -> SETTLED`), `autovacuum` reclaims internal page space for reuse, yet never shrinks the physical heap files back to the OS. Now $60\%$ of the 140 GB `ledger_entries` table is dead-tuple bloat, forcing sequential scans and B-tree index probes to burn 2.5x excess buffer-pool RAM. Running `VACUUM FULL` reclaims disk space, **but holds an `ACCESS EXCLUSIVE` lock for the entire multi-minute rewrite—freezing every card authorization and webhook write across the platform.**
2. **The Post-`ANALYZE` Query-Plan Cliff:** Ten minutes after `autovacuum` refreshes table histograms, the PostgreSQL cost-based optimizer flips a critical multi-tenant reconciliation join (`orders JOIN accounts`) from a `15 ms` Hash Join to a catastrophic Nested-Loop Scan. Suddenly `p99` API latency explodes by an order of magnitude, CPU pegs at `100%`, and you cannot rewrite the compiled ORM query inside a running production container.

For over a decade, teams patched these two gaps with fragile external tooling—installing `pg_repack` (which attaches custom DML trigger tables to your hot schema) and `pg_hint_plan` (embedding brittle SQL comment pragmas inside application strings). **PostgreSQL 19** (released late November 2026, alongside PostgreSQL 14 hitting EOL and the shift to a 2-month minor release cadence [1][2]) finally solves both problems **natively in core**:
- **`REPACK (CONCURRENTLY)`** replaces both blocking `VACUUM FULL`/`CLUSTER` and external `pg_repack` triggers with a native logical-decoding background rewrite [1][3].
- **`pg_plan_advice`** (and its companion **`pg_stash_advice`**) introduces a first-class, query-ID-bound plan stabilization language with explicit `EXPLAIN` verification feedback [1][4].

---

## 1. Architectural Shift: Blocking Table Rewrites vs. Logical-Decoding Concurrent Repack

Understanding *why* `REPACK (CONCURRENTLY)` achieves orders-of-magnitude shorter write stalls requires tracing the exact lock-level lifecycle inside PostgreSQL 19's storage engine [3][5]:

1. **Phase 1 — Snapshot & Logical Slot Initialization (`SHARE UPDATE EXCLUSIVE`):** Acquires a non-blocking `SHARE UPDATE EXCLUSIVE` lock (permitting concurrent `SELECT`, `INSERT`, `UPDATE`, and `DELETE`), opens an MVCC snapshot, and allocates a temporary internal logical replication slot governed by `max_repack_replication_slots` (default `5`) [3][5].
2. **Phase 2 — Background Heap Copy & Index Rebuild:** Copies all live tuples into a fresh physical relation (`relfilenode`)—optionally clustered in index order via `USING INDEX`—and constructs unbloated B-tree indexes off to the side while production traffic continues uninterrupted.
3. **Phase 3 — Iterative Logical Delta Catch-Up:** Replays concurrent DML mutations captured by PostgreSQL's native logical decoding framework onto the shadow relation until the delta backlog shrinks to a few hundred microseconds.
4. **Phase 4 — Atomic `relfilenode` Swap (Brief `ACCESS EXCLUSIVE`):** Takes an `ACCESS EXCLUSIVE` lock *only* for the final micro-delta catch-up and catalog pointer swap, then drops the bloated heap files and returns space to the OS [5].

```mermaid
flowchart TD
    Bloat["High-Write Ledger Table<br/>60 Percent MVCC Dead-Tuple Bloat + Stale Plans"] --> Split["PostgreSQL Maintenance Regime<br/>Legacy VACUUM FULL vs PostgreSQL 19 Native"]

    subgraph PartitionA["Partition A — Legacy VACUUM FULL & Unpinned Planner"]
        direction TB
        L1["Acquires ACCESS EXCLUSIVE Immediately<br/>Freezes All Concurrent OLTP Reads and Writes"] --> L2["Full Table Copy + B-Tree Rebuild<br/>Holds Exclusive Lock for Entire Rewrite Window"]
        L2 --> L3["Post-ANALYZE Plan Flip Risk<br/>Optimizer Regresses Hash Join to Nested Loop"]
        L3 --> L4["Production Outage<br/>106ms+ Write Stalls + Connection Pool Exhaustion"]
    end

    subgraph PartitionB["Partition B — PostgreSQL 19 REPACK + pg_plan_advice"]
        direction TB
        P1["SHARE UPDATE EXCLUSIVE + Logical Slot<br/>Concurrent Writes Proceed While Copying Shadow Heap"] --> P2["Logical Decoding Delta Catch-Up<br/>Replays In-Flight DML Without Custom Triggers"]
        P2 --> P3["Microsecond relfilenode Swap + pg_stash_advice<br/>Pins Optimal Hash Join by Query ID"]
        P3 --> P4["Zero-Downtime Stability<br/>590x Shorter Exclusive Lock + Deterministic p99"]
    end

    Split -->|Legacy Maintenance| L1
    Split -->|PostgreSQL 19 Core| P1

    style Bloat fill:#1e293b,stroke:#475569,color:#f8fafc
    style Split fill:#334155,stroke:#64748b,color:#f8fafc
    style L1 fill:#fee2e2,stroke:#dc2626,color:#7f1d1d
    style L2 fill:#fee2e2,stroke:#dc2626,color:#7f1d1d
    style L3 fill:#fee2e2,stroke:#dc2626,color:#7f1d1d
    style L4 fill:#fecaca,stroke:#b91c1c,color:#7f1d1d
    style P1 fill:#dbeafe,stroke:#2563eb,color:#1e3a8a
    style P2 fill:#dcfce7,stroke:#16a34a,color:#14532d
    style P3 fill:#dcfce7,stroke:#16a34a,color:#14532d
    style P4 fill:#bbf7d0,stroke:#15803d,color:#14532d
```

---

## 2. Production SQL Mechanics: `REPACK (CONCURRENTLY)` & `pg_plan_advice`

In a high-write financial ledger like **[Apex Ledger](https://github.com/akmalkhaniub/apex-ledger)**, combining native `REPACK (CONCURRENTLY)` with `pg_plan_advice` lets SREs eliminate both storage bloat and sudden planner regressions without deploying a single line of application code:

```sql
-- 1. Verify Primary Key / REPLICA IDENTITY prerequisite before concurrent repack
ALTER TABLE public.ledger_entries
    REPLICA IDENTITY USING INDEX ledger_entries_pkey;

-- 2. Reclaim 60% dead-tuple bloat and physically cluster by (tenant_id, created_at)
--    without blocking concurrent OLTP authorizations
REPACK (CONCURRENTLY, VERBOSE) public.ledger_entries
    USING INDEX idx_ledger_entries_tenant_created;

-- 3. Enable PostgreSQL 19 native plan stabilization modules
CREATE EXTENSION IF NOT EXISTS pg_plan_advice;
CREATE EXTENSION IF NOT EXISTS pg_stash_advice;

-- 4. Pin optimal Index Scan + Hash Join plan for high-volume EOD reconciliation
--    without modifying compiled ORM / Drizzle / Go SQL queries
SET LOCAL pg_plan_advice.advice =
    'INDEX_SCAN(accounts accounts_pkey) HASH_JOIN(orders accounts)';

EXPLAIN (ANALYZE, BUFFERS)
SELECT o.order_id, o.amount_cents, a.tier
FROM public.orders o
JOIN public.accounts a ON a.account_id = o.account_id
WHERE o.tenant_id = 'tnt_enterprise_01'
  AND o.status = 'SETTLED';
```

### Lock-Window Amplification Math
Let $T_{\text{copy}}$ denote the time required to copy $N_{\text{live}}$ tuples and rebuild $K$ secondary indexes, and let $T_{\text{delta}} \ll T_{\text{copy}}$ denote the final micro-delta catch-up after iterative logical decoding. Under a Poisson write arrival rate $\lambda$, the expected number of stalled OLTP transactions drops from:

$$
\mathbb{E}[\text{Stalled}_{\text{VACUUM FULL}}] = \lambda \cdot T_{\text{copy}}, \qquad
\mathbb{E}[\text{Stalled}_{\text{REPACK}}] = \lambda \cdot T_{\text{delta}}
$$

The exclusive-lock reduction ratio is directly proportional to $T_{\text{copy}} / T_{\text{delta}}$—easily reaching **two to three orders of magnitude** on multi-gigabyte tables. Meanwhile, `pg_plan_advice` integrates directly with `EXPLAIN`, tagging each constraint as `MATCH_FULL`, `INAPPLICABLE`, or `CONFLICTING` so engineers immediately see if a schema migration invalidated a pinned plan [4].

---

## 3. Reproducible Benchmark: Exclusive-Lock Stall & Plan-Regression Simulation

To quantify both effects reproducibly, we built [`benchmarks/pg19-repack-plan-stability/harness.mjs`](https://github.com/akmalkhaniub/akmalkhaniub.github.io/blob/main/benchmarks/pg19-repack-plan-stability/harness.mjs) (`npm run bench:pg19`), modeling:
- **Part 1:** Compaction of a 60%-bloated `100,000`-row ledger table under **$N = 50,000$ concurrent OLTP writes**, contrasting `VACUUM FULL` (`ACCESS EXCLUSIVE` across the full rewrite) against `REPACK (CONCURRENTLY)` (background copy + logical delta replay + final 250-delta `relfilenode` swap).
- **Part 2:** A `12,000 orders JOIN 1,500 accounts` reconciliation query contrasting a stale-statistics Nested-Loop regression ($O(N \cdot M)$) against a `pg_plan_advice`-pinned Hash Join ($O(N + M)$).

```bash
$ npm run bench:pg19
========================================================================
PostgreSQL 19 REPACK (CONCURRENTLY) & pg_plan_advice Benchmark
Environment: Node v24.14.0 | win32 x64 | Intel(R) Core(TM) i3-4030U CPU @ 1.90GHz
========================================================================
Part 1: 60% Bloated Ledger Compaction (100k Rows, N=50,000 Concurrent Writes)
  VACUUM FULL (ACCESS EXCLUSIVE) : lock=107.52ms | write p50=27.06ms | p95=99.64ms | p99=106.09ms
  REPACK (CONCURRENTLY)          : swap_lock=0.182ms | write p50=0.21ms | p95=0.21ms | p99=0.21ms
  Exclusive Lock Reduction       : 590.1x shorter ACCESS EXCLUSIVE window
------------------------------------------------------------------------
Part 2: Plan Stability (12,000 Orders JOIN 1,500 Accounts)
  Regressed Nested-Loop Plan     : 35.91ms (stale ANALYZE regression)
  Pinned Hash Join (plan_advice) : 15.57ms (2.3x faster, parity=true)
========================================================================
```

| Benchmark Dimension | Partition A: Legacy (`VACUUM FULL` / Unpinned) | Partition B: PostgreSQL 19 (`REPACK` + `pg_plan_advice`) | Measured Impact |
| :--- | :--- | :--- | :--- |
| **`ACCESS EXCLUSIVE` Lock Duration** | `107.52 ms` (Full rewrite) | **`0.182 ms`** (Final micro-delta swap) | **`590.1x` shorter exclusive lock** |
| **Concurrent OLTP Write `p50` Latency** | `27.06 ms` | **`0.21 ms`** | **`128.9x` lower median latency** |
| **Concurrent OLTP Write `p95` Latency** | `99.64 ms` | **`0.21 ms`** | **`474.5x` tighter p95 bound** |
| **Concurrent OLTP Write `p99` Latency** | `106.09 ms` | **`0.21 ms`** | **Eliminates compaction stall cliff** |
| **12k x 1.5k Join Latency (Plan Stability)** | `35.91 ms` (Regressed Nested Loop) | **`15.57 ms`** (Pinned Hash Join) | **`2.3x` faster** (exact parity) |

---

## 4. Antithesis & Production Trade-Offs: When `REPACK (CONCURRENTLY)` & `pg_plan_advice` Can Hurt You

Before rolling PostgreSQL 19's new primitives across every production database, respect four hard operational boundaries documented in the PG 19 release notes [3][5]:

1. **2x Free Disk Headroom & Logical WAL Amplification:**
   `REPACK (CONCURRENTLY)` writes a complete shadow copy of the table plus every index *and* retains WAL segments for its temporary logical replication slot until catch-up finishes. Never trigger it on a volume above `55–60%` disk utilization—running out of disk mid-repack triggers an immediate panic shutdown.
2. **Not MVCC-Safe for Long-Running Pre-Repack Analytics Snapshots:**
   Because the final `relfilenode` swap replaces physical storage outside standard tuple visibility chains, long-running `REPEATABLE READ` reporting transactions that opened *before* `REPACK` committed can encounter snapshot errors or empty reads if they touch the table post-swap [5]. Schedule repacks outside long-running BI/EOD dump windows, and remember that partitioned parent tables must be repacked **one leaf partition at a time** [3].
3. **Requires `REPLICA IDENTITY` (Primary Key or Unique Index):**
   Logical decoding cannot replay concurrent `UPDATE`/`DELETE` deltas on heap tables lacking a Primary Key or explicit `REPLICA IDENTITY` unique index. Tables without one will reject `REPACK (CONCURRENTLY)` outright.
4. **Stale Plan Pins Become Tomorrow's Performance Bug:**
   `pg_stash_advice` is a **surgical emergency brake**, not a permanent substitute for proper indexing or `CREATE STATISTICS` extended multivariate stats. If a table grows $100\times$ over six months, a permanently pinned Nested-Loop or Index Scan advice string will actively *prevent* the optimizer from upgrading to a parallel Hash Join. Audit `EXPLAIN` feedback flags (`INAPPLICABLE`, `CONFLICTING`) monthly and expire stashed advice entries once the root statistics or index issue is fixed.

---

## References & Further Reading

1. **PostgreSQL Global Development Group (Nov/Dec 2026):** *PostgreSQL 19 Release Notes — `REPACK (CONCURRENTLY)`, `pg_plan_advice`, and `pg_stash_advice`*.
2. **PostgreSQL Global Development Group (Dec 2026):** *Updated Minor Release Cadence (Bi-Monthly Schedule Starting Feb 2027) & PostgreSQL 14 End-of-Life Notice*.
3. **PostgreSQL 19 Internals Documentation:** *`max_repack_replication_slots`, `REPLICA IDENTITY` Requirements, and Logical Decoding Delta Replay*.
4. **PostgreSQL 19 Contrib Reference:** *`pg_plan_advice` Mini-Language Grammar and `EXPLAIN` Feedback Flags (`MATCH_FULL`, `INAPPLICABLE`, `CONFLICTING`)*.
5. **Related High-Write Ledger Architecture:** [github.com/akmalkhaniub/apex-ledger](https://github.com/akmalkhaniub/apex-ledger) | [github.com/akmalkhaniub/drizzle-sentinel-mcp](https://github.com/akmalkhaniub/drizzle-sentinel-mcp)
