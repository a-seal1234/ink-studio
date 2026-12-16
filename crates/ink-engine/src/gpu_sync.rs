//! Bounded waits for GPU buffer readbacks.
//!
//! `device.poll(Wait { timeout: None })` followed by a bare `rx.recv()` can block the render
//! thread forever if the map callback never fires (device lost / TDR, invalid submission).
//! Every readback goes through [`wait_for_buffer_map`] instead, which gives up after
//! [`GPU_MAP_TIMEOUT`] and returns an `Err` the caller can recover from.

use std::sync::mpsc::Receiver;
#[cfg(not(target_arch = "wasm32"))]
use std::sync::mpsc::TryRecvError;
use std::time::Duration;
#[cfg(not(target_arch = "wasm32"))]
use std::time::Instant;

/// Upper bound for one readback. Windows TDR resets a hung GPU after ~2 s, so anything
/// past this is a lost device, not a slow one.
pub const GPU_MAP_TIMEOUT: Duration = Duration::from_secs(10);

pub type MapReceiver = Receiver<Result<(), wgpu::BufferAsyncError>>;

/// Hard cap on tiles per commit chunk. 64 RGBA8 tiles = 16 MiB storage + 2 × 16 MiB
/// MAP_READ staging, instead of up to 256 MiB + 512 MiB when the chunk followed pool capacity.
pub const MAX_COMMIT_CHUNK_TILES: usize = 64;

/// Tiles per commit chunk for a stroke touching `jobs` tiles.
///
/// Keeps the pool-pinning rule (one chunk ≤ capacity/2, or capacity/4 when two chunks are in
/// flight) and additionally caps the chunk so its storage buffer, bound whole, never exceeds
/// the device's `max_storage_buffer_binding_size` (128 MiB on default limits).
pub fn commit_chunk_tiles(
    device: &wgpu::Device,
    pool_capacity: usize,
    jobs: usize,
    bytes_per_tile: usize,
) -> usize {
    chunk_tiles_for(
        pool_capacity,
        jobs,
        bytes_per_tile,
        device.limits().max_storage_buffer_binding_size as u64,
    )
}

fn chunk_tiles_for(
    pool_capacity: usize,
    jobs: usize,
    bytes_per_tile: usize,
    max_binding_bytes: u64,
) -> usize {
    let single = (pool_capacity / 2).max(1);
    let by_pool = if jobs > single { (single / 2).max(1) } else { single };
    let by_binding = ((max_binding_bytes / bytes_per_tile.max(1) as u64) as usize).max(1);
    let limit = MAX_COMMIT_CHUNK_TILES.min(by_binding);
    if by_pool <= limit {
        by_pool
    } else {
        // Capping forces multiple chunks, two of which can be in flight: keep pins ≤ capacity.
        limit.min((pool_capacity / 4).max(1))
    }
}

/// Waits for `submission` (or the latest submission when `None`) and for the `map_async`
/// callback that reports into `rx`. On any failure the pending map on `buffer` is cancelled
/// (`unmap`) so the buffer can be mapped again later, and an `Err` naming `what` is returned.
pub fn wait_for_buffer_map(
    device: &wgpu::Device,
    buffer: &wgpu::Buffer,
    submission: Option<wgpu::SubmissionIndex>,
    rx: &MapReceiver,
    what: &str,
) -> Result<(), String> {
    let res = wait_inner(device, submission, rx, what);
    if res.is_err() {
        buffer.unmap();
    }
    res
}

/// True when `err` (from [`wait_for_buffer_map`]) means the GPU itself stopped answering
/// (poll failure, timeout, or a dropped map callback) rather than a local mapping problem.
/// Callers escalate these to device-lost recovery instead of just dropping the operation.
pub fn is_gpu_wait_failure(err: &str) -> bool {
    err.contains("GPU wait failed")
        || err.contains("buffer map timed out")
        || err.contains("map callback dropped")
}

/// Waits (bounded by [`GPU_MAP_TIMEOUT`]) for all submitted GPU work. Use instead of
/// `poll(PollType::wait_indefinitely())`, which has no upper bound on a wedged device.
pub fn wait_idle(device: &wgpu::Device) -> Result<(), String> {
    device
        .poll(wgpu::PollType::Wait {
            submission_index: None,
            timeout: Some(GPU_MAP_TIMEOUT),
        })
        .map(|_| ())
        .map_err(|e| format!("GPU wait_idle failed: {e}"))
}

fn wait_inner(
    device: &wgpu::Device,
    submission: Option<wgpu::SubmissionIndex>,
    rx: &MapReceiver,
    what: &str,
) -> Result<(), String> {
    #[cfg(target_arch = "wasm32")]
    {
        // WASM is single-threaded: `std::thread::sleep` and a blocking `rx` drain cannot
        // exist there. Reaching this function means a readback wait leaked onto the WASM
        // path — the commit must go through the non-blocking `map_async` state machine
        // (`GpuBrushEngine::pending_wasm_chunks` + `EngineCore::poll_pending_wasm_commits`)
        // instead. Fail loudly instead of panicking inside std with "can't sleep".
        let _ = (device, submission, rx, what);
        panic!(
            "gpu_sync: blocking buffer-map wait ({what}) is not allowed on wasm32 — \
             use the async commit readback state machine"
        );
    }
    #[cfg(not(target_arch = "wasm32"))]
    {
    let deadline = Instant::now() + GPU_MAP_TIMEOUT;
    device
        .poll(wgpu::PollType::Wait {
            submission_index: submission,
            timeout: Some(GPU_MAP_TIMEOUT),
        })
        .map_err(|e| format!("{what}: GPU wait failed: {e}"))?;
    loop {
        match rx.try_recv() {
            Ok(Ok(())) => return Ok(()),
            Ok(Err(e)) => return Err(format!("{what}: buffer map failed: {e}")),
            Err(TryRecvError::Disconnected) => {
                return Err(format!("{what}: map callback dropped without a result"))
            }
            Err(TryRecvError::Empty) => {
                if Instant::now() >= deadline {
                    return Err(format!(
                        "{what}: buffer map timed out after {} s",
                        GPU_MAP_TIMEOUT.as_secs()
                    ));
                }
                let _ = device.poll(wgpu::PollType::Poll);
                std::thread::sleep(Duration::from_millis(1));
            }
        }
    }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const TILE: usize = 256 * 256 * 4;
    const BIND_128M: u64 = 128 << 20;

    #[test]
    fn manga_b4_full_fill_on_ultra_pool_stays_within_binding_limit() {
        // 816 tiles, 2048-slot pool: previously one 816-tile chunk -> 256 MiB storage binding.
        let n = chunk_tiles_for(2048, 816, TILE, BIND_128M);
        assert_eq!(n, MAX_COMMIT_CHUNK_TILES);
        assert!((n.next_power_of_two() * TILE) as u64 <= BIND_128M);
    }

    #[test]
    fn small_pools_keep_pinning_rule() {
        // Two chunks in flight pin base+dst slots: 4 * chunk must fit the pool.
        for cap in [16usize, 64, 130, 200, 256, 1024] {
            for jobs in [1usize, 10, 40, 100, 500, 900] {
                let n = chunk_tiles_for(cap, jobs, TILE, BIND_128M);
                assert!(n >= 1);
                assert!(n <= MAX_COMMIT_CHUNK_TILES);
                if jobs > n {
                    assert!(4 * n <= cap.max(4), "cap={cap} jobs={jobs} chunk={n}");
                } else {
                    assert!(2 * n <= cap.max(2), "cap={cap} jobs={jobs} chunk={n}");
                }
            }
        }
    }

    #[test]
    fn tiny_binding_limit_wins() {
        assert_eq!(chunk_tiles_for(2048, 816, TILE, (TILE * 8) as u64), 8);
    }
}
