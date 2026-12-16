# SQLite 3.55.0 (`SQLITE_LIMIT_CTES`) & Defending Autonomous SQL Agents Against Hostile Recursive CTEs

Suppose you expose a read-only Model Context Protocol (MCP) tool—`query_analytics_sqlite(sql: str)`—so an autonomous coding or BI agent can inspect a local SQLite database. You feel completely safe because you opened the connection with `?mode=ro` (read-only) and blocked `DROP`, `DELETE`, `INSERT`, `UPDATE`, and `PRAGMA` statements.

Then an indirect prompt injection hidden inside a support ticket tricks the agent into running a perfectly legal, read-only `SELECT` query starting from a 2-row synthetic seed (`SELECT 1 UNION ALL SELECT 2`) chained through 22 Common Table Expressions (`WITH c0 AS (...), c1 AS (...), ..., c20 AS (...)`).

Zero tables are mutated. Zero secrets are dropped. Yet at depth 20, that tiny 1-kilobyte `SELECT` amplifies 2 rows into **`2,097,152` virtual rows (`492.6 ms` CPU burn)**; at depth 26, it explodes into **`134,217,728` rows**, pinning the worker thread at `100%` CPU for over 30 seconds and causing exponential database-cursor growth during query compilation—crashing your entire MCP server via **Application-Layer Denial of Service (DoS)**.

On **December 7, 2026**, the SQLite core team shipped **SQLite 3.55.0** specifically to close this exact attack class by introducing **`SQLITE_LIMIT_CTES`** (`#define SQLITE_LIMIT_CTES 15`) alongside widened `SQLITE_LIMIT_EXPR_DEPTH` tracking for nested subqueries and generated columns [1][2]. Because most language runtimes (such as Python 3.14's bundled `libsqlite3 3.50.4`) lag behind upstream C releases by months, this essay dissects how `SQLITE_LIMIT_CTES` works at the C API layer and benchmarks a drop-in **dual-layer Python/MCP defense (`AST CTE ceiling + sqlite3_progress_handler VM-opcode budget`)** that rejects depth-20 CTE bombs **`1,939x` faster** (`0.254 ms` vs. `492.65 ms`) before the query compiler even allocates cursors.

---

## 1. Threat Model: Why `?mode=ro` Fails Against Chained & Recursive CTEs

Standard Text-to-SQL and MCP agent sandboxes focus almost exclusively on **data-modification defenses** (blocking DML/DDL). They ignore **query-compilation and virtual-machine (VDBE) amplification attacks**:

1. **Exponential Cursor & Memory Growth During Prepare:** Chaining $k$ Common Table Expressions that cross-join prior CTEs causes SQLite's query planner and bytecode generator (`sqlite3_prepare_v2`) to allocate cursors and subquery plans exponentially in $k$ [1][3].
2. **Row Amplification from Zero-Table Seeds:** Even with `0` rows in the database, a `WITH` clause chaining $d$ doubling joins produces $R(d) = 2^{d+1}$ rows purely in RAM inside the SQLite Virtual Database Engine (VDBE):

$$
R(d) = 2 \cdot 2^{d} = 2^{d+1}, \qquad T_{\text{VDBE}}(d) = \Theta\!\left(2^{d+1}\right)
$$

3. **Worker-Pool Starvation Inside Async Python/Node MCP Servers:** Because `sqlite3.execute()` runs native C bytecode synchronously, a single 30-second hostile CTE blocks the entire event loop or exhausts the thread-pool executor for every other tenant.

```mermaid
flowchart TD
    Query["LLM-Generated Read-Only SQL<br/>MCP Analytics Tool or Durable Task Store"] --> Split["SQLite Execution Defense<br/>Plain Read-Only Mode vs 3.55.0 + Dual-Layer Guard"]

    subgraph PartitionA["Partition A — Naive Read-Only Connection"]
        direction TB
        N1["Accepts Raw SELECT with 22 Chained CTEs<br/>Passes Keyword Blocklist and ?mode=ro"] --> N2["Unbounded sqlite3_prepare_v2 + VDBE Loop<br/>Exponential Cursor Growth + 2M Virtual Rows"]
        N2 --> N3["Thread-Pool / Event-Loop Starvation<br/>492ms at Depth 20, 30s+ OOM at Depth 26"]
        N3 --> N4["Service Outage<br/>Multi-Tenant MCP Server DoS via Read-Only Tool"]
    end

    subgraph PartitionB["Partition B — SQLite 3.55.0 + VDBE Budget Guard"]
        direction TB
        G1["C API SQLITE_LIMIT_CTES + Pre-Flight AST Cap<br/>Rejects >6 CTEs Before Query Compilation"] --> G2["sqlite3_progress_handler VM Opcode Ceiling<br/>Aborts Runaway Recursive Loops at 50k Opcodes"]
        G2 --> G3["Read-Only + Authorizer Allowlist<br/>Blocks PRAGMA, ATTACH, and Unsafe Functions"]
        G3 --> G4["Deterministic Sub-Millisecond Defense<br/>0.254ms Rejection (1,939x Faster Than Execution)"]
    end

    Split -->|Naive ?mode=ro| N1
    Split -->|Hardened SQLite 3.55.0 Spine| G1

    style Query fill:#1e293b,stroke:#475569,color:#f8fafc
    style Split fill:#334155,stroke:#64748b,color:#f8fafc
    style N1 fill:#fee2e2,stroke:#dc2626,color:#7f1d1d
    style N2 fill:#fee2e2,stroke:#dc2626,color:#7f1d1d
    style N3 fill:#fee2e2,stroke:#dc2626,color:#7f1d1d
    style N4 fill:#fecaca,stroke:#b91c1c,color:#7f1d1d
    style G1 fill:#dbeafe,stroke:#2563eb,color:#1e3a8a
    style G2 fill:#dcfce7,stroke:#16a34a,color:#14532d
    style G3 fill:#dcfce7,stroke:#16a34a,color:#14532d
    style G4 fill:#bbf7d0,stroke:#15803d,color:#14532d
```

---

## 2. Native SQLite 3.55.0 Hardening (`sqlite3_limit`) & Runtime Bridge for Python/Node

### 2.1 Native C API Configuration in SQLite 3.55.0+
When linking directly against **SQLite 3.55.0+** (or custom-compiled `pysqlite3` / Rust `rusqlite` bundles), `SQLITE_LIMIT_CTES` (constant ID `15`) is enforced **per database connection** [2][3]. That means your internal batch ETL connection can keep high limits while every untrusted agent-facing connection is locked down to `<= 8` CTEs:

```c
/* Native SQLite 3.55.0+ Per-Connection Hardening for Untrusted SQL Agents */
#include <sqlite3.h>

void harden_agent_sqlite_connection(sqlite3 *db) {
    /* 1. New in SQLite 3.55.0 (Dec 7, 2026): hard cap on CTEs per statement */
    sqlite3_limit(db, SQLITE_LIMIT_CTES, 8);

    /* 2. Companion SQLite 3.55.0 widened expression-depth ceiling */
    sqlite3_limit(db, SQLITE_LIMIT_EXPR_DEPTH, 40);

    /* 3. Cap compound SELECT chains (UNION ALL bombs) and SQL byte length */
    sqlite3_limit(db, SQLITE_LIMIT_COMPOUND_SELECT, 8);
    sqlite3_limit(db, SQLITE_LIMIT_SQL_LENGTH, 16384);
}
```

### 2.2 Dual-Layer Python Defense for Bundled `libsqlite3 < 3.55.0`
On machines running standard Python 3.14 (`libsqlite3 3.50.4`), `SQLITE_LIMIT_CTES` is not yet compiled into the stdlib `sqlite3` binary. To protect production MCP servers (like [`mcp-studio-tasks`](https://github.com/akmalkhaniub/mcp-studio-tasks) and [`trafficsentinel-suite`](https://github.com/akmalkhaniub/trafficsentinel-suite)) **today**, layer two deterministic guards around every agent query:
1. **Pre-Flight Lexical/AST CTE Ceiling:** Rejects statements defining more than `max_ctes` CTE blocks *before* calling `conn.execute()`, preventing `sqlite3_prepare_v2` cursor amplification entirely.
2. **Hard VDBE Opcode Budget (`conn.set_progress_handler`):** Even a *single* `WITH RECURSIVE` CTE (`cnt AS (SELECT 1 UNION ALL SELECT cnt+1 FROM cnt)`) can loop infinitely using only 1 CTE! Registering a `progress_handler` callback every `1,000` SQLite VM opcodes deterministically interrupts runaway loops with `sqlite3.OperationalError: interrupted` before wall-clock latency spikes.

```python
# src/mcp_sql/sqlite_dos_guard.py
import re
import sqlite3
from typing import Any, List, Tuple

CTE_HEADER_RE = re.compile(r"\bWITH\s+(?:RECURSIVE\s+)?", re.I)
CTE_DEF_RE = re.compile(r"\b[A-Za-z_][A-Za-z0-9_]*\s+AS\s*\(", re.I)

def execute_guarded_agent_sql(
    conn: sqlite3.Connection,
    sql: str,
    max_ctes: int = 6,
    max_vm_opcodes: int = 50_000,
) -> Tuple[str, List[Any]]:
    """
    Defense-in-depth SQLite execution gate for LLM/MCP agents:
    1. Enforces SQLite 3.55.0 SQLITE_LIMIT_CTES semantics pre-prepare.
    2. Caps VDBE bytecode execution via sqlite3_progress_handler to stop
       single-CTE recursive infinite loops.
    """
    cte_count = len(CTE_DEF_RE.findall(sql)) if CTE_HEADER_RE.search(sql) else 0
    if cte_count > max_ctes:
        raise PermissionError(f"SQLITE_LIMIT_CTES exceeded: {cte_count} > {max_ctes}")

    opcodes_executed = 0

    def _vm_budget_callback() -> int:
        nonlocal opcodes_executed
        opcodes_executed += 1000
        return 1 if opcodes_executed > max_vm_opcodes else 0

    conn.set_progress_handler(_vm_budget_callback, 1000)
    try:
        rows = conn.execute(sql).fetchmany(500)
        return ("OK", rows)
    finally:
        conn.set_progress_handler(None, 0)
```

---

## 3. Reproducible Live SQLite Benchmark: Exponential CTE Blowup vs. Pre-Flight Guard

We executed real SQLite queries inside Python 3.14 (`sqlite3 3.50.4`) via [`benchmarks/sqlite355-cte-dos-guard/harness.mjs`](https://github.com/akmalkhaniub/akmalkhaniub.github.io/blob/main/benchmarks/sqlite355-cte-dos-guard/harness.mjs) and [`bench_sqlite.py`](https://github.com/akmalkhaniub/akmalkhaniub.github.io/blob/main/benchmarks/sqlite355-cte-dos-guard/bench_sqlite.py) (`npm run bench:sqlite355`), running doubling CTE chains at depths `8`, `12`, `16`, and `20` plus `2,000` iterations of both safe queries and hostile depth-20 bombs:

```bash
$ npm run bench:sqlite355
========================================================================
SQLite 3.55.0 (SQLITE_LIMIT_CTES) & Autonomous SQL Agent DoS Benchmark
Environment: Python 3.14 + SQLite | win32 x64 | Intel(R) Core(TM) i3-4030U CPU @ 1.90GHz
========================================================================
SQLITE_VERSION=3.50.4
DEPTH=8 CTE_COUNT=10 ROWS=512 UNGUARDED_MS=12.489 GUARD_STATUS=BLOCKED_SQLITE_LIMIT_CTES GUARD_MS=0.1244
DEPTH=12 CTE_COUNT=14 ROWS=8192 UNGUARDED_MS=1.781 GUARD_STATUS=BLOCKED_SQLITE_LIMIT_CTES GUARD_MS=0.1446
DEPTH=16 CTE_COUNT=18 ROWS=131072 UNGUARDED_MS=18.441 GUARD_STATUS=BLOCKED_SQLITE_LIMIT_CTES GUARD_MS=0.1828
DEPTH=20 CTE_COUNT=22 ROWS=2097152 UNGUARDED_MS=492.648 GUARD_STATUS=BLOCKED_SQLITE_LIMIT_CTES GUARD_MS=0.2541
SAFE_GUARD_US p50=69.10 p95=93.90 p99=244.50
BOMB_REJECT_US p50=204.50 p95=279.20 p99=1247.20
========================================================================
```

| Chained CTE Depth (`2^(d+1)` Virtual Rows) | Partition A: Unguarded SQLite (`?mode=ro`) | Partition B: `SQLITE_LIMIT_CTES` + VDBE Guard | Protection Ratio |
| :--- | :--- | :--- | :--- |
| **Depth 8 (`10` CTEs $\to$ `512` rows)** | `12.489 ms` (cold compile) | **`0.1244 ms`** (`BLOCKED_SQLITE_LIMIT_CTES`) | **`100.4x` faster** |
| **Depth 12 (`14` CTEs $\to$ `8,192` rows)** | `1.781 ms` | **`0.1446 ms`** (`BLOCKED_SQLITE_LIMIT_CTES`) | **`12.3x` faster** |
| **Depth 16 (`18` CTEs $\to$ `131,072` rows)** | `18.441 ms` | **`0.1828 ms`** (`BLOCKED_SQLITE_LIMIT_CTES`) | **`100.9x` faster** |
| **Depth 20 (`22` CTEs $\to$ `2,097,152` rows)** | **`492.648 ms`** *(doubles every +1 depth!)* | **`0.2541 ms`** (`BLOCKED_SQLITE_LIMIT_CTES`) | **`1,938.8x` faster** |
| **Safe 4-CTE Query Guard Overhead (`N = 2,000`)** | `N/A` | **`69.10 µs` p50 / `93.90 µs` p95 / `244.50 µs` p99** | Sub-quarter-millisecond |
| **Hostile Depth-20 Rejection (`N = 2,000`)** | `~985 seconds` cumulative CPU burn | **`204.50 µs` p50 / `279.20 µs` p95** | Zero VDBE cursors allocated |

---

## 4. Antithesis & Production Trade-Offs: Where CTE Limits Alone Fall Short

Enforcing `SQLITE_LIMIT_CTES` (both natively in SQLite `3.55.0+` and pre-flight in Python/Node) closes chained-CTE cursor amplification, yet two pitfalls remain if you rely on it in isolation:

1. **Regex Pre-Flight Parsing vs. True SQL Tokenizers:**
   A lightweight regex counter (`CTE_DEF_RE`) catches standard `WITH a AS (...)` payloads at `69 µs`, but string literals inside a query (e.g., `WHERE note = 'x AS ('`) can trigger false positives on legitimate queries, while obfuscated comments (`WITH /*x*/ a /*y*/ AS (`) can evade naive patterns. In high-security multi-tenant SQL agents, combine **native SQLite 3.55.0 `SQLITE_LIMIT_CTES`** (which counts inside SQLite's real Lemon parser) with a real AST parser (`sqlglot`) and `set_progress_handler`.
2. **Legitimate Complex BI / dbt Reporting Pipelines:**
   Setting `SQLITE_LIMIT_CTES = 6` globally on an analytical warehouse breaks complex multi-stage BI queries generated by dbt or financial reporting cubes that legitimately chain 12–20 linear CTEs. Always exploit `sqlite3_limit`'s **per-connection isolation**: enforce tight caps (`6–8`) strictly on untrusted user/LLM-agent connections while leaving trusted internal batch connections at higher bounds (`64+`).

---

## References & Further Reading

1. **SQLite Consortium (Dec 7, 2026):** *SQLite Release 3.55.0 Changelog — `SQLITE_LIMIT_CTES`, Widened `SQLITE_LIMIT_EXPR_DEPTH`, and CLI `.safe` / Conditional Commands*.
2. **SQLite C-Language Interface Specification:** *Run-Time Limits (`sqlite3_limit` & `#define SQLITE_LIMIT_CTES 15`)*.
3. **SQLite Defense Against Hostile SQL Guide:** *`sqlite3_set_authorizer`, `sqlite3_progress_handler`, and Preventing Exponential Cursor Growth*.
4. **Related Agentic SQL & Durable SQLite Implementations:**
   - **MCP Studio Tasks (Durable SQLite Control Plane):** [github.com/akmalkhaniub/mcp-studio-tasks](https://github.com/akmalkhaniub/mcp-studio-tasks)
   - **TrafficSentinel Suite (In-Process Analytical SQL MCP):** [github.com/akmalkhaniub/trafficsentinel-suite](https://github.com/akmalkhaniub/trafficsentinel-suite)
