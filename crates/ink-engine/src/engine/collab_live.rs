//! Live stroke streaming for collaboration (author side).
//!
//! While a collaboration session is connected (`collab_points_enabled`), every raster brush
//! stroke is announced to the host as it is drawn: `CollabLiveStrokeStart` once the first
//! stabilized point exists, `CollabLiveStrokeChunk` with the stabilized / ruler-snapped points
//! (throttled to ~30 ms or 8 points so the 240 Hz local path never waits on IPC), and
//! `CollabLiveStrokeCancel` when the stroke is abandoned. The commit (`StrokeCommitted`) uses
//! the same `stroke-<seed>` id; the remaining points are flushed right before it.

use super::*;
use crate::stroke::CubicBezierSegment;
#[cfg(target_arch = "wasm32")]
use web_time::Instant;
#[cfg(not(target_arch = "wasm32"))]
use std::time::Instant;

/// Points emitted per chunk at most before a forced send.
pub(super) const COLLAB_LIVE_CHUNK_POINTS: usize = 8;
/// Max time points wait before they are sent.
pub(super) const COLLAB_LIVE_CHUNK_INTERVAL: Duration = Duration::from_millis(30);

pub(super) struct CollabLiveStroke {
    pub doc_id: String,
    pub layer_id: String,
    pub stroke_id: String,
    pub brush_size: f32,
    pub symmetry: Option<SymmetryRulerConfig>,
    /// `CollabLiveStrokeStart` was sent (it waits for the first stabilized point).
    pub started: bool,
    pub pending: Vec<CommittedStrokePoint>,
    pub last_emit: Instant,
}

impl EngineCore {
    /// Opens the live stream for the stroke that was just begun. `first_point` is the
    /// stabilized initial point when the pipeline produced one already.
    pub(super) fn begin_collab_live_stroke(
        &mut self,
        doc_id: &str,
        layer_id: &str,
        stroke_seed: u64,
        brush_size: f32,
        is_mask_stroke: bool,
        is_selection_stroke: bool,
        first_point: Option<&StrokePoint>,
        sealed_segments: &[CubicBezierSegment],
    ) {
        // A stroke that ended without a commit must not stay "live" on peers.
        self.cancel_collab_live_stroke();
        if !self.collab_points_enabled || is_mask_stroke || is_selection_stroke {
            return;
        }
        let symmetry = self.symmetry_ruler.filter(|cfg| cfg.is_active());
        self.collab_live = Some(CollabLiveStroke {
            doc_id: doc_id.to_string(),
            layer_id: layer_id.to_string(),
            stroke_id: format!("stroke-{stroke_seed}"),
            brush_size,
            symmetry,
            started: false,
            pending: Vec::with_capacity(32),
            last_emit: Instant::now(),
        });
        self.capture_collab_live_points(first_point, sealed_segments);
    }

    /// Records the stabilized output of one pipeline step and sends a chunk when it is due.
    pub(super) fn capture_collab_live_points(
        &mut self,
        initial_point: Option<&StrokePoint>,
        sealed_segments: &[CubicBezierSegment],
    ) {
        let Some(live) = self.collab_live.as_mut() else {
            return;
        };
        if let Some(p) = initial_point {
            push_finite(&mut live.pending, CommittedStrokePoint::from(p.clone()));
        }
        if !sealed_segments.is_empty() {
            let mut tmp: Vec<StrokePoint> = Vec::with_capacity(16);
            Self::sample_segments_to_points(sealed_segments, live.brush_size, &mut tmp);
            for p in tmp {
                push_finite(&mut live.pending, CommittedStrokePoint::from(p));
            }
        }
        self.pump_collab_live_stroke(false);
    }

    /// Sends the start event (once the first point exists) and any due chunk.
    pub(super) fn pump_collab_live_stroke(&mut self, force: bool) {
        let mut events: Vec<EngineEvent> = Vec::new();
        if let Some(live) = self.collab_live.as_mut() {
            if !live.started && !live.pending.is_empty() {
                let first = live.pending.remove(0);
                live.started = true;
                live.last_emit = Instant::now();
                events.push(EngineEvent::CollabLiveStrokeStart {
                    doc_id: live.doc_id.clone(),
                    layer_id: live.layer_id.clone(),
                    stroke_id: live.stroke_id.clone(),
                    first_point: first,
                    symmetry_ruler: live.symmetry,
                });
            }
            let due = force
                || live.pending.len() >= COLLAB_LIVE_CHUNK_POINTS
                || live.last_emit.elapsed() >= COLLAB_LIVE_CHUNK_INTERVAL;
            if live.started && due && !live.pending.is_empty() {
                live.last_emit = Instant::now();
                events.push(EngineEvent::CollabLiveStrokeChunk {
                    doc_id: live.doc_id.clone(),
                    layer_id: live.layer_id.clone(),
                    stroke_id: live.stroke_id.clone(),
                    points: std::mem::take(&mut live.pending),
                });
            }
        }
        for evt in events {
            self.send_reliable_event(evt);
        }
    }

    /// Per-frame housekeeping: sends due chunks, and cancels a live stroke whose stroke is
    /// gone without a commit (e.g. an empty stroke that recorded nothing).
    pub(super) fn tick_collab_live_stroke(&mut self) {
        if self.collab_live.is_none() {
            return;
        }
        if self.active_gpu_stroke.is_none() && self.pending_post_present_commit_ms.is_none() {
            self.cancel_collab_live_stroke();
        } else {
            self.pump_collab_live_stroke(false);
        }
    }

    /// Flushes the remaining points before the stroke's `StrokeCommitted` goes out. Returns
    /// nothing; the live state stays until `take_collab_live_for_commit`.
    pub(super) fn flush_collab_live_stroke(&mut self) {
        self.pump_collab_live_stroke(true);
    }

    /// Ends the live stream of `stroke_id` because its commit is being sent.
    pub(super) fn end_collab_live_for_commit(&mut self, stroke_id: &str) {
        if self.collab_live.as_ref().is_some_and(|l| l.stroke_id == stroke_id) {
            self.pump_collab_live_stroke(true);
            self.collab_live = None;
        }
    }

    /// Tells peers to drop the live stroke (abort, layer switch, focus loss, Escape).
    pub(super) fn cancel_collab_live_stroke(&mut self) {
        if let Some(live) = self.collab_live.take() {
            if live.started {
                self.send_reliable_event(EngineEvent::CollabLiveStrokeCancel {
                    doc_id: live.doc_id,
                    layer_id: live.layer_id,
                    stroke_id: live.stroke_id,
                });
            }
        }
    }
}

#[inline]
fn push_finite(out: &mut Vec<CommittedStrokePoint>, p: CommittedStrokePoint) {
    if p.x.is_finite() && p.y.is_finite() {
        let mut p = p;
        if !p.pressure.is_finite() {
            p.pressure = 1.0;
        }
        if !p.width.is_finite() {
            p.width = 0.0;
        }
        out.push(p);
    }
}
