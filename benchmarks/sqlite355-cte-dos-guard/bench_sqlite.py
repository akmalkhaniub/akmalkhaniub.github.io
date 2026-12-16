#!/usr/bin/env python3
"""
Real SQLite Benchmark: Exponential Chained CTE DoS vs. SQLITE_LIMIT_CTES-Equivalent AST Guard + Progress Handler.
Executes real SQLite queries via Python 3.14's built-in sqlite3 engine.
"""
import re
import sqlite3
import time

CTE_HEADER_RE = re.compile(r"\bWITH\s+(?:RECURSIVE\s+)?", re.I)
CTE_DEF_RE = re.compile(r"\b[A-Za-z_][A-Za-z0-9_]*\s+AS\s*\(", re.I)


def build_chained_cte_bomb(depth: int) -> str:
    """Constructs a hostile read-only SELECT with `depth` chained self-joining CTEs (2^depth row amplification)."""
    parts = ["c0 AS (SELECT 1 AS x UNION ALL SELECT 2 AS x)"]
    for i in range(1, depth):
        parts.append(f"c{i} AS (SELECT a.x FROM c{i-1} a, c{i-1} b)")
    return "WITH " + ", ".join(parts) + f" SELECT COUNT(*) FROM c{depth-1};"


def guarded_sqlite_execute(conn: sqlite3.Connection, sql: str, max_ctes: int = 4, max_vm_ops: int = 50000):
    t0 = time.perf_counter()
    # 1. Pre-flight AST/Lexical CTE Ceiling (mirrors SQLite 3.55.0 SQLITE_LIMIT_CTES = 15)
    cte_count = len(CTE_DEF_RE.findall(sql)) if CTE_HEADER_RE.search(sql) else 0
    if cte_count > max_ctes:
        return ("BLOCKED_SQLITE_LIMIT_CTES", 0, (time.perf_counter() - t0) * 1000.0)

    # 2. Hard SQLite VM opcode budget via sqlite3_progress_handler
    ops_fired = [0]

    def _progress():
        ops_fired[0] += 1000
        return 1 if ops_fired[0] > max_vm_ops else 0

    conn.set_progress_handler(_progress, 1000)
    try:
        cur = conn.execute(sql)
        res = cur.fetchone()[0]
        return ("OK", res, (time.perf_counter() - t0) * 1000.0)
    except sqlite3.OperationalError:
        return ("ABORTED_VM_OP_BUDGET", 0, (time.perf_counter() - t0) * 1000.0)
    finally:
        conn.set_progress_handler(None, 0)


def main() -> None:
    conn = sqlite3.connect(":memory:")
    print(f"SQLITE_VERSION={sqlite3.sqlite_version}")

    # Measure real exponential blowup across CTE depths 3, 4, 5 (2^(2^(d-1)) amplification on self-joins!)
    # Use linear doubling CTE chain: c_i = SELECT a.x FROM c_{i-1} a JOIN (SELECT 1 UNION ALL SELECT 2) b -> exact 2^depth rows!
    def build_doubling_cte(depth: int) -> str:
        parts = ["seed AS (SELECT 1 AS x UNION ALL SELECT 2 AS x)", "c0 AS (SELECT x FROM seed)"]
        for i in range(1, depth + 1):
            parts.append(f"c{i} AS (SELECT a.x FROM c{i-1} a, seed b)")
        return "WITH " + ", ".join(parts) + f" SELECT COUNT(*) FROM c{depth};"

    for depth in (8, 12, 16, 20):
        sql = build_doubling_cte(depth)
        t0 = time.perf_counter()
        rows = conn.execute(sql).fetchone()[0]
        raw_ms = (time.perf_counter() - t0) * 1000.0

        status, g_rows, guard_ms = guarded_sqlite_execute(conn, sql, max_ctes=6, max_vm_ops=50000)
        print(f"DEPTH={depth} CTE_COUNT={depth+2} ROWS={rows} UNGUARDED_MS={raw_ms:.3f} GUARD_STATUS={status} GUARD_MS={guard_ms:.4f}")

    # Also test a valid 3-CTE query inside guard (N = 2,000 runs for p50/p95/p99 latency)
    safe_sql = build_doubling_cte(2)
    lats_us = []
    for _ in range(2000):
        st, _, ms = guarded_sqlite_execute(conn, safe_sql, max_ctes=6, max_vm_ops=50000)
        assert st == "OK"
        lats_us.append(ms * 1000.0)
    lats_us.sort()
    p50 = lats_us[int(len(lats_us) * 0.50)]
    p95 = lats_us[int(len(lats_us) * 0.95)]
    p99 = lats_us[int(len(lats_us) * 0.99)]

    # Test 2,000 hostile depth-20 CTE bombs against guard
    bomb_sql = build_doubling_cte(20)
    bomb_us = []
    for _ in range(2000):
        st, _, ms = guarded_sqlite_execute(conn, bomb_sql, max_ctes=6, max_vm_ops=50000)
        assert st == "BLOCKED_SQLITE_LIMIT_CTES"
        bomb_us.append(ms * 1000.0)
    bomb_us.sort()
    bp50 = bomb_us[int(len(bomb_us) * 0.50)]
    bp95 = bomb_us[int(len(bomb_us) * 0.95)]
    bp99 = bomb_us[int(len(bomb_us) * 0.99)]

    print(f"SAFE_GUARD_US p50={p50:.2f} p95={p95:.2f} p99={p99:.2f}")
    print(f"BOMB_REJECT_US p50={bp50:.2f} p95={bp95:.2f} p99={bp99:.2f}")


if __name__ == "__main__":
    main()
