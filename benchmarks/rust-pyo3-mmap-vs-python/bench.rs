// Native Rust 1.98.0 Benchmark: Single-Row Levenshtein Fuzzy Search + Zero-Copy Byte-Slice Log Aggregation
// Mirrors the core algorithms of py-fastfuzzy-rs (single-row DP + multi-thread fan-out)
// and logpulse-rs (zero-copy byte slicing + lock-free thread-local map-reduce fold).
use std::cmp::min;
use std::collections::HashMap;
use std::env;
use std::fs;
use std::thread;
use std::time::Instant;

fn levenshtein_single_row(s1: &[u8], s2: &[u8], prev: &mut Vec<usize>, curr: &mut Vec<usize>) -> usize {
    let (src, tgt) = if s1.len() < s2.len() { (s1, s2) } else { (s2, s1) };
    let n = src.len();
    prev.clear();
    prev.extend(0..=n);
    curr.resize(n + 1, 0);

    for (j, &c_tgt) in tgt.iter().enumerate() {
        curr[0] = j + 1;
        for (i, &c_src) in src.iter().enumerate() {
            let cost = if c_src == c_tgt { 0 } else { 1 };
            curr[i + 1] = min(curr[i] + 1, min(prev[i + 1] + 1, prev[i] + cost));
        }
        prev.copy_from_slice(curr);
    }
    prev[n]
}

fn bench_fuzzy(candidates: &[String], query: &str, threads: usize) -> (f64, usize) {
    let t0 = Instant::now();
    let q = query.as_bytes();
    let mut matches = 0usize;

    if threads <= 1 {
        let mut prev = Vec::with_capacity(64);
        let mut curr = Vec::with_capacity(64);
        for c in candidates {
            let d = levenshtein_single_row(q, c.as_bytes(), &mut prev, &mut curr);
            if d <= 5 {
                matches += 1;
            }
        }
    } else {
        let chunk_size = (candidates.len() + threads - 1) / threads;
        matches = thread::scope(|s| {
            let mut handles = Vec::new();
            for chunk in candidates.chunks(chunk_size) {
                handles.push(s.spawn(move || {
                    let mut local = 0usize;
                    let mut prev = Vec::with_capacity(64);
                    let mut curr = Vec::with_capacity(64);
                    for c in chunk {
                        let d = levenshtein_single_row(q, c.as_bytes(), &mut prev, &mut curr);
                        if d <= 5 {
                            local += 1;
                        }
                    }
                    local
                }));
            }
            handles.into_iter().map(|h| h.join().unwrap()).sum()
        });
    }
    (t0.elapsed().as_secs_f64() * 1000.0, matches)
}

fn parse_line_zero_copy(line: &[u8]) -> Option<(u16, f64, &str)> {
    // Fast byte scan for JSON log line: {"status":200,"latency_ms":42.50,"path":"/api/v1/orders"}
    let s = std::str::from_utf8(line).ok()?;
    let st_idx = s.find("\"status\":")? + 9;
    let st_end = st_idx + s[st_idx..].find(',')?;
    let status: u16 = s[st_idx..st_end].parse().ok()?;

    let lat_idx = s.find("\"latency_ms\":")? + 13;
    let lat_end = lat_idx + s[lat_idx..].find(',')?;
    let latency: f64 = s[lat_idx..lat_end].parse().ok()?;

    let p_idx = s.find("\"path\":\"")? + 8;
    let p_end = p_idx + s[p_idx..].find('"')?;
    let path = &s[p_idx..p_end];
    Some((status, latency, path))
}

fn bench_log_scan(data: &[u8], threads: usize) -> (f64, u64, f64) {
    let t0 = Instant::now();
    let lines: Vec<&[u8]> = data.split(|&b| b == b'\n').filter(|l| !l.is_empty()).collect();
    let chunk_size = (lines.len() + threads - 1) / threads;

    let (total_req, mut all_lat) = thread::scope(|s| {
        let mut handles = Vec::new();
        for chunk in lines.chunks(chunk_size) {
            handles.push(s.spawn(move || {
                let mut count = 0u64;
                let mut paths: HashMap<&str, u64> = HashMap::with_capacity(16);
                let mut lats: Vec<f64> = Vec::with_capacity(chunk.len());
                for &line in chunk {
                    if let Some((_st, lat, path)) = parse_line_zero_copy(line) {
                        count += 1;
                        *paths.entry(path).or_insert(0) += 1;
                        lats.push(lat);
                    }
                }
                (count, lats)
            }));
        }
        let mut total = 0u64;
        let mut merged_lats = Vec::with_capacity(lines.len());
        for h in handles {
            let (c, l) = h.join().unwrap();
            total += c;
            merged_lats.extend(l);
        }
        (total, merged_lats)
    });

    all_lat.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    let p99 = all_lat[((all_lat.len() as f64) * 0.99) as usize];
    (t0.elapsed().as_secs_f64() * 1000.0, total_req, p99)
}

fn main() {
    let args: Vec<String> = env::args().collect();
    let log_path = args.get(1).map(|s| s.as_str()).unwrap_or("sample_200k.log");
    let threads = thread::available_parallelism().map(|n| n.get()).unwrap_or(4);

    // 1. Fuzzy Matching Workload (50,000 realistic API/SKU strings)
    let prefixes = ["orders_v2_checkout_", "payments_iso8583_", "inventory_sku_sync_", "auth_dpop_verify_", "billing_ledger_eod_"];
    let candidates: Vec<String> = (0..50_000)
        .map(|i| format!("{}{:06}", prefixes[i % prefixes.len()], i))
        .collect();
    let query = "payments_iso8583_004215";

    let (fuzzy_1t_ms, m1) = bench_fuzzy(&candidates, query, 1);
    let (fuzzy_mt_ms, m2) = bench_fuzzy(&candidates, query, threads);

    // 2. Zero-Copy Log Scan Workload (200,000 JSON log lines)
    let raw = fs::read(log_path).expect("log file missing");
    let (log_1t_ms, req1, p99_1) = bench_log_scan(&raw, 1);
    let (log_mt_ms, req2, p99_2) = bench_log_scan(&raw, threads);

    println!("RUST_THREADS={}", threads);
    println!("RUST_FUZZY_1T_MS={:.3} MATCHES={}", fuzzy_1t_ms, m1);
    println!("RUST_FUZZY_MT_MS={:.3} MATCHES={}", fuzzy_mt_ms, m2);
    println!("RUST_LOG_1T_MS={:.3} REQS={} P99={:.2}", log_1t_ms, req1, p99_1);
    println!("RUST_LOG_MT_MS={:.3} REQS={} P99={:.2}", log_mt_ms, req2, p99_2);
}
