// Reproducible Go 1.26.3 Benchmark:
//   1. Dense Small-Object Span Allocation & GC Overhead (run with GOEXPERIMENT=nogreenteagc vs. default Green Tea GC)
//   2. High-Throughput HTTP BFF Handler (Next.js 16.5 route.go equivalent)
package main

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"flag"
	"fmt"
	"net/http"
	"runtime"
	"runtime/debug"
	"sort"
	"time"
)

type SpanNode struct {
	ID       uint64
	Tenant   string
	Meta     [4]uint64
	Left     *SpanNode
	Right    *SpanNode
}

func buildTree(depth int, id uint64) *SpanNode {
	if depth == 0 {
		return &SpanNode{ID: id, Tenant: "tnt_prod"}
	}
	return &SpanNode{
		ID:     id,
		Tenant: "tnt_prod",
		Left:   buildTree(depth-1, id*2),
		Right:  buildTree(depth-1, id*2+1),
	}
}

func runGCBench() {
	const rounds = 22
	const ringSize = 16
	ring := make([]*SpanNode, ringSize)

	var before, after runtime.MemStats
	runtime.GC()
	runtime.ReadMemStats(&before)

	var pauseNs []uint64
	t0 := time.Now()
	for r := 0; r < rounds; r++ {
		// Depth 14 = 32,767 small pointer-rich structs per tree (~3.2MB live pointer graph)
		ring[r%ringSize] = buildTree(14, uint64(r+1))
		if r%3 == 0 {
			var gs debug.GCStats
			debug.ReadGCStats(&gs)
			for _, p := range gs.Pause {
				pauseNs = append(pauseNs, uint64(p.Nanoseconds()))
			}
		}
	}
	wallMs := float64(time.Since(t0).Microseconds()) / 1000.0
	runtime.ReadMemStats(&after)

	gcCycles := after.NumGC - before.NumGC
	totalPauseMs := float64(after.PauseTotalNs-before.PauseTotalNs) / 1e6
	avgPauseUs := 0.0
	if gcCycles > 0 {
		avgPauseUs = float64(after.PauseTotalNs-before.PauseTotalNs) / float64(gcCycles) / 1e3
	}
	sort.Slice(pauseNs, func(i, j int) bool { return pauseNs[i] < pauseNs[j] })
	p99PauseUs := 0.0
	if len(pauseNs) > 0 {
		p99PauseUs = float64(pauseNs[int(float64(len(pauseNs))*0.99)]) / 1e3
	}

	// Keep ring alive
	sink := uint64(0)
	for _, n := range ring {
		if n != nil {
			sink += n.ID
		}
	}
	fmt.Printf("GO_GC_WALL_MS=%.2f CYCLES=%d TOTAL_PAUSE_MS=%.3f AVG_PAUSE_US=%.2f P99_PAUSE_US=%.2f SINK=%d\n",
		wallMs, gcCycles, totalPauseMs, avgPauseUs, p99PauseUs, sink)
}

type OrderReq struct {
	TenantID string `json:"tenant_id"`
	OrderID  string `json:"order_id"`
	Items    []int  `json:"items"`
}

type OrderResp struct {
	OrderID   string `json:"order_id"`
	Total     int    `json:"total"`
	Digest    string `json:"digest"`
	Runtime   string `json:"runtime"`
}

func runHTTPServer(addr string) {
	mux := http.NewServeMux()
	mux.HandleFunc("/api/bff/order", func(w http.ResponseWriter, r *http.Request) {
		var req OrderReq
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			http.Error(w, "bad json", http.StatusBadRequest)
			return
		}
		sum := 0
		for _, v := range req.Items {
			sum += v
		}
		h := sha256.Sum256([]byte(fmt.Sprintf("%s:%s:%d", req.TenantID, req.OrderID, sum)))
		resp := OrderResp{
			OrderID: req.OrderID,
			Total:   sum,
			Digest:  hex.EncodeToString(h[:8]),
			Runtime: "go1.26-route.go",
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(resp)
	})
	_ = http.ListenAndServe(addr, mux)
}

func main() {
	mode := flag.String("mode", "gc", "gc or server")
	addr := flag.String("addr", "127.0.0.1:18082", "listen addr")
	flag.Parse()

	if *mode == "server" {
		runHTTPServer(*addr)
	} else {
		runGCBench()
	}
}
