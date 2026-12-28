// Native Rust 1.98.0 Benchmark: Checked-Arithmetic & Slice-Bounds HTTP Auth Header Parser
// vs. Unchecked C-Style Wrapping Length Subtraction (Oracle24Shell CVE-2026-127507 pattern).
use std::time::Instant;

const FRAMES: usize = 200_000;

/// Simulates legacy C-style unchecked unsigned subtraction (e.g. `payload_len = total_len - prefix_len`)
/// where a crafted malformed header shorter than `prefix_len` wraps around to usize::MAX (integer underflow).
#[inline(never)]
fn parse_c_style_wrapping(frame: &[u8], prefix_len: usize) -> (bool, usize) {
    let total_len = frame.len();
    // Classic C unsigned underflow: when total_len < prefix_len, wrapping_sub produces ~2^64 - 1!
    let rem = total_len.wrapping_sub(prefix_len);
    if rem > 1_000_000_000 {
        // Underflow occurred! In C/C++, copying or writing `buf[rem]` triggers OOB write / RCE.
        return (true, 0);
    }
    (false, rem)
}

/// Rust memory-safe parser using `checked_sub` + `.get()` bounds-checked slicing:
/// mathematically impossible to underflow or perform out-of-bounds memory writes.
#[inline(never)]
fn parse_rust_checked(frame: &[u8], prefix_len: usize) -> Option<usize> {
    let rem = frame.len().checked_sub(prefix_len)?;
    let slice = frame.get(prefix_len..prefix_len + rem)?;
    Some(slice.len())
}

fn main() {
    let valid_hdr = b"Authorization: Basic dXNlcjpwYXNzMTIzNDU2";
    let crafted_underflow = b"Auth"; // len=4 < prefix_len=15 -> triggers integer underflow in C-style math!

    let mut frames: Vec<&[u8]> = Vec::with_capacity(FRAMES);
    for i in 0..FRAMES {
        if i % 10 == 0 {
            frames.push(crafted_underflow);
        } else {
            frames.push(valid_hdr);
        }
    }

    // Partition A: C-style unchecked wrapping subtraction
    let t0 = Instant::now();
    let mut c_underflows = 0usize;
    let mut c_bytes = 0usize;
    for &f in &frames {
        let (underflow, n) = parse_c_style_wrapping(f, 15);
        if underflow {
            c_underflows += 1;
        } else {
            c_bytes += n;
        }
    }
    let c_ms = t0.elapsed().as_secs_f64() * 1000.0;

    // Partition B: Rust checked_sub + slice.get()
    let t1 = Instant::now();
    let mut r_rejected = 0usize;
    let mut r_bytes = 0usize;
    for &f in &frames {
        match parse_rust_checked(f, 15) {
            Some(n) => r_bytes += n,
            None => r_rejected += 1,
        }
    }
    let r_ms = t1.elapsed().as_secs_f64() * 1000.0;

    let ns_per_frame_c = (c_ms * 1_000_000.0) / (FRAMES as f64);
    let ns_per_frame_r = (r_ms * 1_000_000.0) / (FRAMES as f64);

    println!("FRAMES={}", FRAMES);
    println!("C_STYLE_WRAPPING_MS={:.4} NS_PER_FRAME={:.2} UNDERFLOW_OOB_TRIGGERS={} VALID_BYTES={}", c_ms, ns_per_frame_c, c_underflows, c_bytes);
    println!("RUST_CHECKED_MS={:.4} NS_PER_FRAME={:.2} SAFELY_REJECTED={} VALID_BYTES={}", r_ms, ns_per_frame_r, r_rejected, r_bytes);
}
