//! Centripetal Catmull–Rom spline generator, provisional Hermite stitching,
//! and exact arc-length resampler with zero-drift carry-over.
//!
//! Ported from `src/engine/SplineGenerator.ts` and `src/engine/BrushEngine.ts`.

use super::StrokePoint;

/// Cubic Bézier curve segment carrying interpolated stylus attributes at endpoints.
#[derive(Debug, Clone, Copy)]
pub struct CubicBezierSegment {
    pub p0: StrokePoint,
    pub cp1x: f64,
    pub cp1y: f64,
    pub cp2x: f64,
    pub cp2y: f64,
    pub p3: StrokePoint,
    /// Cubic Hermite end slopes `[at p0, at p3]` of pressure, per unit Bézier parameter.
    /// Equal to `p3 - p0` at both ends for plain linear interpolation.
    pub pressure_tan: [f32; 2],
    /// Cubic Hermite end slopes `[at p0, at p3]` of base width, per unit Bézier parameter.
    pub width_tan: [f32; 2],
}

impl CubicBezierSegment {
    /// Builds a segment whose pressure/width interpolate linearly between the endpoints.
    #[inline]
    pub fn new(p0: StrokePoint, cp1x: f64, cp1y: f64, cp2x: f64, cp2y: f64, p3: StrokePoint) -> Self {
        let dp = p3.pressure - p0.pressure;
        let dw = p3.width - p0.width;
        Self {
            p0,
            cp1x,
            cp1y,
            cp2x,
            cp2y,
            p3,
            pressure_tan: [dp, dp],
            width_tan: [dw, dw],
        }
    }

    /// Evaluates position `(x, y)` and unnormalized tangent `(tx, ty)` at parameter `t` in `[0, 1]`.
    #[inline]
    pub fn eval_pos_tangent(&self, t: f64) -> (f64, f64, f64, f64) {
        let u = 1.0 - t;
        let u2 = u * u;
        let t2 = t * t;
        let b0 = u2 * u;
        let b1 = 3.0 * u2 * t;
        let b2 = 3.0 * u * t2;
        let b3 = t2 * t;

        let x = b0 * self.p0.x + b1 * self.cp1x + b2 * self.cp2x + b3 * self.p3.x;
        let y = b0 * self.p0.y + b1 * self.cp1y + b2 * self.cp2y + b3 * self.p3.y;

        let tx = 3.0 * u2 * (self.cp1x - self.p0.x)
            + 6.0 * u * t * (self.cp2x - self.cp1x)
            + 3.0 * t2 * (self.p3.x - self.cp2x);
        let ty = 3.0 * u2 * (self.cp1y - self.p0.y)
            + 6.0 * u * t * (self.cp2y - self.cp1y)
            + 3.0 * t2 * (self.p3.y - self.cp2y);

        (x, y, tx, ty)
    }

    /// Interpolates stylus metadata along the segment at parameter `t`: pressure and width with
    /// a monotone cubic Hermite (C1 across knots, no overshoot, see [`Self::pressure_tan`]),
    /// tilt/twist/velocity/timestamp linearly.
    #[inline]
    pub fn sample_point(&self, t: f64) -> StrokePoint {
        let tc = t.clamp(0.0, 1.0);
        let tf = tc as f32;
        let (x, y, _, _) = self.eval_pos_tangent(tc);
        let t2 = tf * tf;
        let t3 = t2 * tf;
        let h00 = 2.0 * t3 - 3.0 * t2 + 1.0;
        let h10 = t3 - 2.0 * t2 + tf;
        let h01 = -2.0 * t3 + 3.0 * t2;
        let h11 = t3 - t2;
        let pressure = h00 * self.p0.pressure
            + h10 * self.pressure_tan[0]
            + h01 * self.p3.pressure
            + h11 * self.pressure_tan[1];
        let width = h00 * self.p0.width
            + h10 * self.width_tan[0]
            + h01 * self.p3.width
            + h11 * self.width_tan[1];
        StrokePoint {
            x,
            y,
            pressure: pressure.clamp(0.0, 1.0),
            width: width.max(0.0),
            tilt_x: self.p0.tilt_x + (self.p3.tilt_x - self.p0.tilt_x) * tf,
            tilt_y: self.p0.tilt_y + (self.p3.tilt_y - self.p0.tilt_y) * tf,
            twist: interpolate_angle_deg(self.p0.twist, self.p3.twist, tf),
            velocity: self.p0.velocity + (self.p3.velocity - self.p0.velocity) * tc,
            timestamp_ms: self.p0.timestamp_ms
                + (self.p3.timestamp_ms - self.p0.timestamp_ms) * tc,
            is_corner: tc >= 0.9999 && self.p3.is_corner,
        }
    }

    /// Builds a linear (straight-line) cubic Bézier segment between two points.
    #[inline]
    pub fn linear(p0: StrokePoint, p3: StrokePoint) -> Self {
        Self::new(
            p0,
            p0.x + (p3.x - p0.x) / 3.0,
            p0.y + (p3.y - p0.y) / 3.0,
            p0.x + (p3.x - p0.x) * (2.0 / 3.0),
            p0.y + (p3.y - p0.y) * (2.0 / 3.0),
            p3,
        )
    }
}

/// Monotone (Fritsch–Butland) slope of a scalar stylus channel at a knot, per unit Bézier
/// parameter of a segment whose positional speed at that knot is `speed` (`|dPos/dt|`).
///
/// Both segments sharing a knot derive the same per-arc-length slope from the same
/// `(prev, knot, next)` triple, so pressure/width are C1 along the stroke. Local extrema get a
/// flat slope, so the curve never overshoots its samples (no width bulges, no pressure > 1).
/// Returns `None` when a neighbouring chord is degenerate (caller keeps the linear slope).
#[inline]
fn monotone_knot_slope(
    v_prev: f32,
    v: f32,
    v_next: f32,
    d_prev: f64,
    d_next: f64,
    speed: f64,
) -> Option<f32> {
    if d_prev < 1e-3 || d_next < 1e-3 {
        return None;
    }
    let s0 = (v - v_prev) as f64 / d_prev;
    let s1 = (v_next - v) as f64 / d_next;
    if s0 * s1 <= 0.0 {
        return Some(0.0);
    }
    let m = 2.0 * s0 * s1 / (s0 + s1);
    Some((m * speed) as f32)
}

/// Hermite end slopes for one channel of segment `p1 -> p2`, clamped to the monotone bound
/// `|m| <= 3 * |delta|`.
#[inline]
#[allow(clippy::too_many_arguments)]
fn monotone_segment_tangents(
    v0: f32,
    v1: f32,
    v2: f32,
    v3: f32,
    d01: f64,
    d12: f64,
    d23: f64,
    speed1: f64,
    speed2: f64,
) -> [f32; 2] {
    let delta = v2 - v1;
    let bound = 3.0 * delta.abs();
    let m1 = monotone_knot_slope(v0, v1, v2, d01, d12, speed1).unwrap_or(delta);
    let m2 = monotone_knot_slope(v1, v2, v3, d12, d23, speed2).unwrap_or(delta);
    [m1.clamp(-bound, bound), m2.clamp(-bound, bound)]
}

/// Wrap-aware angular interpolation (TASK-206: shared with the engine
/// segment resamplers, which previously interpolated twist plain-linear
/// and swept backwards across the 0/360 seam).
#[inline]
pub fn interpolate_angle_deg_wrap(a: f32, b: f32, t: f32) -> f32 {
    interpolate_angle_deg(a, b, t)
}

#[inline]
fn interpolate_angle_deg(a: f32, b: f32, t: f32) -> f32 {
    let mut delta = (b - a) % 360.0;
    if delta > 180.0 {
        delta -= 360.0;
    } else if delta < -180.0 {
        delta += 360.0;
    }
    a + delta * t
}

/// Converts 4 knots `(p0, p1, p2, p3)` into a centripetal Catmull–Rom cubic Bézier segment
/// spanning `p1 -> p2` with Barry–Goldman parameterization (`alpha = 0.5`), handle clamping
/// (`0.38 * d12`), and degenerate micro-chord protection (`< 1e-3`).
///
/// Exact port of `SplineGenerator.centripetalCatmullRomToBezier`.
pub fn centripetal_catmull_rom_to_bezier(
    p0: StrokePoint,
    p1: StrokePoint,
    p2: StrokePoint,
    p3: StrokePoint,
    tension: f64,
) -> CubicBezierSegment {
    let d01 = (p1.x - p0.x).hypot(p1.y - p0.y);
    let d12 = (p2.x - p1.x).hypot(p2.y - p1.y);
    let d23 = (p3.x - p2.x).hypot(p3.y - p2.y);

    if d12 < 1e-3 {
        return CubicBezierSegment::linear(p1, p2);
    }

    // Sharp corner C0 continuity: zero tangents across corner boundaries
    let left_corner = p1.is_corner;
    let right_corner = p2.is_corner;

    let alpha = 0.5f64;
    let dt0 = d01.max(1e-4).powf(alpha);
    let dt1 = d12.max(1e-4).powf(alpha);
    let dt2 = d23.max(1e-4).powf(alpha);

    let scale = (1.0 - tension.clamp(0.0, 1.0)).max(0.0);

    // Incoming tangent at p1
    let (t1x, t1y) = if left_corner || d01 < 1e-3 {
        ((p2.x - p1.x) * scale, (p2.y - p1.y) * scale)
    } else {
        let m1x = ((p1.x - p0.x) / dt0 - (p2.x - p0.x) / (dt0 + dt1) + (p2.x - p1.x) / dt1) * dt1;
        let m1y = ((p1.y - p0.y) / dt0 - (p2.y - p0.y) / (dt0 + dt1) + (p2.y - p1.y) / dt1) * dt1;
        (m1x * scale, m1y * scale)
    };

    // Outgoing tangent at p2
    let (t2x, t2y) = if right_corner || d23 < 1e-3 {
        ((p2.x - p1.x) * scale, (p2.y - p1.y) * scale)
    } else {
        let m2x = ((p2.x - p1.x) / dt1 - (p3.x - p1.x) / (dt1 + dt2) + (p3.x - p2.x) / dt2) * dt1;
        let m2y = ((p2.y - p1.y) / dt1 - (p3.y - p1.y) / (dt1 + dt2) + (p3.y - p2.y) / dt2) * dt1;
        (m2x * scale, m2y * scale)
    };

    // Clamp handle lengths to 0.38 * d12 to prevent lateral bulge on sharp un-cornered bends
    // and prevent backward-pointing handles (hairpin overshoot loops).
    let chord_ux = (p2.x - p1.x) / d12;
    let chord_uy = (p2.y - p1.y) / d12;
    let max_handle = 0.38 * d12;

    let mut h1x = t1x / 3.0;
    let mut h1y = t1y / 3.0;
    let h1_fwd = h1x * chord_ux + h1y * chord_uy;
    if h1_fwd < 0.0 {
        // Project out backward component so cp1 never shoots behind p1 to create a loop
        h1x -= h1_fwd * chord_ux;
        h1y -= h1_fwd * chord_uy;
    }
    let h1_len = h1x.hypot(h1y);
    if h1_len > max_handle && h1_len > 1e-6 {
        let f = max_handle / h1_len;
        h1x *= f;
        h1y *= f;
    }

    let mut h2x = t2x / 3.0;
    let mut h2y = t2y / 3.0;
    let h2_fwd = h2x * chord_ux + h2y * chord_uy;
    if h2_fwd < 0.0 {
        h2x -= h2_fwd * chord_ux;
        h2y -= h2_fwd * chord_uy;
    }
    let h2_len = h2x.hypot(h2y);
    if h2_len > max_handle && h2_len > 1e-6 {
        let f = max_handle / h2_len;
        h2x *= f;
        h2y *= f;
    }

    // C1 monotone pressure/width along the spline (removes width "kinks" at every input
    // sample when the pen moves fast or pressure changes quickly).
    let speed1 = 3.0 * h1x.hypot(h1y);
    let speed2 = 3.0 * h2x.hypot(h2y);
    let mut seg = CubicBezierSegment::new(
        p1,
        p1.x + h1x,
        p1.y + h1y,
        p2.x - h2x,
        p2.y - h2y,
        p2,
    );
    seg.pressure_tan = monotone_segment_tangents(
        p0.pressure,
        p1.pressure,
        p2.pressure,
        p3.pressure,
        d01,
        d12,
        d23,
        speed1,
        speed2,
    );
    seg.width_tan = monotone_segment_tangents(
        p0.width, p1.width, p2.width, p3.width, d01, d12, d23, speed1, speed2,
    );
    seg
}

/// Generates a provisional Hermite segment spanning `p1 -> p2` before `p3` arrives,
/// ensuring zero-latency live stroke rendering and seamless speculative prediction.
pub fn generate_provisional_segment(
    p0: Option<StrokePoint>,
    p1: StrokePoint,
    p2: StrokePoint,
) -> CubicBezierSegment {
    let chord_x = p2.x - p1.x;
    let chord_y = p2.y - p1.y;
    let d12 = chord_x.hypot(chord_y);
    if d12 < 1e-3 || p1.is_corner || p2.is_corner {
        return CubicBezierSegment::linear(p1, p2);
    }

    let Some(prev) = p0 else {
        return CubicBezierSegment::linear(p1, p2);
    };

    let d01 = (p1.x - prev.x).hypot(p1.y - prev.y);
    if d01 < 1e-3 {
        return CubicBezierSegment::linear(p1, p2);
    }

    // Incoming tangent at p1 blended toward chord direction
    let dt0 = d01.sqrt();
    let dt1 = d12.sqrt();
    let m1x = ((p1.x - prev.x) / dt0 - (p2.x - prev.x) / (dt0 + dt1) + (p2.x - p1.x) / dt1) * dt1;
    let m1y = ((p1.y - prev.y) / dt0 - (p2.y - prev.y) / (dt0 + dt1) + (p2.y - p1.y) / dt1) * dt1;

    let max_handle = 0.38 * d12;
    let chord_ux = chord_x / d12;
    let chord_uy = chord_y / d12;
    let mut h1x = m1x / 3.0;
    let mut h1y = m1y / 3.0;
    let h1_fwd = h1x * chord_ux + h1y * chord_uy;
    if h1_fwd < 0.0 {
        h1x -= h1_fwd * chord_ux;
        h1y -= h1_fwd * chord_uy;
    }
    let h1_len = h1x.hypot(h1y);
    if h1_len > max_handle && h1_len > 1e-6 {
        let f = max_handle / h1_len;
        h1x *= f;
        h1y *= f;
    }

    // Natural quadratic-like end handle at p2
    let cp2x = p2.x - chord_x * 0.33;
    let cp2y = p2.y - chord_y * 0.33;

    // Incoming pressure/width slope continues the previous sealed segment's C1 profile;
    // the unknown far end stays linear until the next knot arrives.
    let speed1 = 3.0 * h1x.hypot(h1y);
    let speed2 = 3.0 * (chord_x * 0.33).hypot(chord_y * 0.33);
    let mut seg = CubicBezierSegment::new(p1, p1.x + h1x, p1.y + h1y, cp2x, cp2y, p2);
    seg.pressure_tan = monotone_segment_tangents(
        prev.pressure,
        p1.pressure,
        p2.pressure,
        p2.pressure,
        d01,
        d12,
        0.0,
        speed1,
        speed2,
    );
    seg.width_tan = monotone_segment_tangents(
        prev.width, p1.width, p2.width, p2.width, d01, d12, 0.0, speed1, speed2,
    );
    seg
}

/// Converts a complete list of `StrokePoint`s into centripetal Catmull–Rom Bézier segments
/// (respecting `is_corner` breaks for C0 continuity).
pub fn polyline_to_bezier_segments(points: &[StrokePoint], tension: f64) -> Vec<CubicBezierSegment> {
    if points.len() < 2 {
        return Vec::new();
    }
    let n = points.len();
    let mut segs = Vec::with_capacity(n - 1);
    for i in 0..(n - 1) {
        let p0 = if i == 0 || points[i].is_corner {
            points[i]
        } else {
            points[i - 1]
        };
        let p1 = points[i];
        let p2 = points[i + 1];
        let p3 = if i + 2 >= n || points[i + 1].is_corner {
            points[i + 1]
        } else {
            points[i + 2]
        };
        segs.push(centripetal_catmull_rom_to_bezier(p0, p1, p2, p3, tension));
    }
    segs
}

/// Streaming spline builder that accepts stabilized knots incrementally and emits
/// sealed centripetal Catmull–Rom segments while exposing the trailing unsealed knots
/// for speculative head prediction.
#[derive(Debug, Clone)]
pub struct SplineGenerator {
    tension: f64,
    knots: Vec<StrokePoint>,
    /// Index of the next unsealed segment start (`knots[sealed_until] -> knots[sealed_until + 1]`).
    sealed_until: usize,
}

impl SplineGenerator {
    pub fn new(tension: f64) -> Self {
        Self {
            tension,
            knots: Vec::with_capacity(64),
            sealed_until: 0,
        }
    }

    pub fn reset(&mut self) {
        self.knots.clear();
        self.sealed_until = 0;
    }

    pub fn knots(&self) -> &[StrokePoint] {
        &self.knots
    }

    pub fn sealed_until(&self) -> usize {
        self.sealed_until
    }

    /// Updates the most recent knot's pressure/width/tilt/twist in place (for stationary
    /// press-and-swell before movement) without injecting a degenerate zero-length segment.
    pub fn update_last_knot_pressure(&mut self, pt: StrokePoint) {
        if let Some(last) = self.knots.last_mut() {
            last.pressure = pt.pressure;
            last.width = pt.width;
            last.tilt_x = pt.tilt_x;
            last.tilt_y = pt.tilt_y;
            last.twist = pt.twist;
            last.timestamp_ms = pt.timestamp_ms;
        }
    }

    /// Appends a knot and returns any newly sealed `CubicBezierSegment`s.
    ///
    /// Sharp corners immediately seal all pending segments up to the corner so C0
    /// continuity is never blurred across an apex.
    pub fn push_knot(&mut self, pt: StrokePoint) -> Vec<CubicBezierSegment> {
        // Guard against duplicate coincident points unless corner flag changes
        if let Some(last) = self.knots.last() {
            let d = (pt.x - last.x).hypot(pt.y - last.y);
            if d < 1e-3 && !pt.is_corner {
                return Vec::new();
            }
        }

        self.knots.push(pt);
        let mut emitted = Vec::new();
        let n = self.knots.len();

        // Whenever a corner arrives, seal immediately up to it
        if pt.is_corner && n >= 2 {
            while self.sealed_until + 1 < n {
                let i = self.sealed_until;
                let p0 = if i == 0 || self.knots[i].is_corner {
                    self.knots[i]
                } else {
                    self.knots[i - 1]
                };
                let p1 = self.knots[i];
                let p2 = self.knots[i + 1];
                let p3 = if i + 2 < n && !p2.is_corner {
                    self.knots[i + 2]
                } else {
                    p2
                };
                emitted.push(centripetal_catmull_rom_to_bezier(
                    p0,
                    p1,
                    p2,
                    p3,
                    self.tension,
                ));
                self.sealed_until += 1;
            }
            return emitted;
        }

        // Standard Catmull–Rom sealing: segment [i -> i+1] can seal once knot i+2 exists
        while self.sealed_until + 2 < n {
            let i = self.sealed_until;
            let p0 = if i == 0 || self.knots[i].is_corner {
                self.knots[i]
            } else {
                self.knots[i - 1]
            };
            let p1 = self.knots[i];
            let p2 = self.knots[i + 1];
            let p3 = if self.knots[i + 1].is_corner {
                self.knots[i + 1]
            } else {
                self.knots[i + 2]
            };
            emitted.push(centripetal_catmull_rom_to_bezier(
                p0,
                p1,
                p2,
                p3,
                self.tension,
            ));
            self.sealed_until += 1;
        }

        emitted
    }

    /// Seals the remaining trailing segment(s) on pen-up.
    pub fn finish(&mut self) -> Vec<CubicBezierSegment> {
        let mut emitted = Vec::new();
        let n = self.knots.len();
        while self.sealed_until + 1 < n {
            let i = self.sealed_until;
            let p0 = if i == 0 || self.knots[i].is_corner {
                self.knots[i]
            } else {
                self.knots[i - 1]
            };
            let p1 = self.knots[i];
            let p2 = self.knots[i + 1];
            let p3 = if i + 2 < n && !p2.is_corner {
                self.knots[i + 2]
            } else {
                p2
            };
            emitted.push(centripetal_catmull_rom_to_bezier(
                p0,
                p1,
                p2,
                p3,
                self.tension,
            ));
            self.sealed_until += 1;
        }
        emitted
    }

    /// Builds the current unsealed provisional trailing segment(s) WITHOUT mutating state.
    pub fn provisional_tail(&self) -> Vec<CubicBezierSegment> {
        let mut out = Vec::new();
        let n = self.knots.len();
        for i in self.sealed_until..n.saturating_sub(1) {
            let p0 = if i == 0 || self.knots[i].is_corner {
                None
            } else {
                Some(self.knots[i - 1])
            };
            out.push(generate_provisional_segment(
                p0,
                self.knots[i],
                self.knots[i + 1],
            ));
        }
        out
    }
}

/// Exact arc-length lookup table for a [`CubicBezierSegment`] enabling uniform
/// arc-length dab spacing with exact carry-over across segment boundaries.
#[derive(Debug, Clone)]
pub struct ArcLengthTable {
    samples: usize,
    cum_len: Vec<f64>,
    pub total_length: f64,
}

impl ArcLengthTable {
    pub fn build(seg: &CubicBezierSegment, samples: usize) -> Self {
        let n = samples.clamp(8, 256);
        let mut cum_len = Vec::with_capacity(n + 1);
        cum_len.push(0.0);
        let mut prev_x = seg.p0.x;
        let mut prev_y = seg.p0.y;
        let mut acc = 0.0;
        for i in 1..=n {
            let t = i as f64 / n as f64;
            let (x, y, _, _) = seg.eval_pos_tangent(t);
            acc += (x - prev_x).hypot(y - prev_y);
            cum_len.push(acc);
            prev_x = x;
            prev_y = y;
        }
        Self {
            samples: n,
            cum_len,
            total_length: acc,
        }
    }

    /// Maps target arc-length distance `s` in `[0, total_length]` to curve parameter `t` in `[0, 1]`
    /// via binary search + linear interpolation.
    pub fn t_at_distance(&self, s: f64) -> f64 {
        if self.total_length <= 1e-6 || s <= 0.0 {
            return 0.0;
        }
        if s >= self.total_length {
            return 1.0;
        }
        let mut lo = 0usize;
        let mut hi = self.samples;
        while lo + 1 < hi {
            let mid = (lo + hi) >> 1;
            if self.cum_len[mid] <= s {
                lo = mid;
            } else {
                hi = mid;
            }
        }
        let seg_start = self.cum_len[lo];
        let seg_end = self.cum_len[hi];
        let span = (seg_end - seg_start).max(1e-9);
        let frac = ((s - seg_start) / span).clamp(0.0, 1.0);
        (lo as f64 + frac) / self.samples as f64
    }
}

/// Sample emitted by [`ArcLengthResampler`] along a spline segment.
#[derive(Debug, Clone, Copy)]
pub struct ResampledPoint {
    pub point: StrokePoint,
    pub angle_rad: f64,
    pub arc_distance: f64,
    pub step_distance: f64,
}

/// Stateful dimensionless-phase arc-length resampler integrating normalized spacing phase
/// `du = ds / step(s)` with fractional phase carry-over `remainder_phase in [0, 1)` across segments.
///
/// Using dimensionless phase integration (instead of absolute pixel jumps) ensures rapid thick-to-thin
/// pressure drops and tapers never produce disconnected dotty beads.
#[derive(Debug, Clone)]
pub struct ArcLengthResampler {
    /// Dimensionless phase accumulated since the last emitted dab, strictly in `[0.0, 1.0)`.
    pub remainder_phase: f64,
    /// True once at least one dab has been stamped at stroke start (prevents double-stamping `s = 0.0`).
    pub has_emitted_first: bool,
    pub total_arc_length: f64,
    pub last_angle_rad: f64,
    pub has_last_angle: bool,
    pub initial_angle_rad: f64,
    pub has_initial_angle: bool,
}

impl Default for ArcLengthResampler {
    fn default() -> Self {
        Self::new()
    }
}

impl ArcLengthResampler {
    pub fn new() -> Self {
        Self {
            remainder_phase: 0.0,
            has_emitted_first: false,
            total_arc_length: 0.0,
            last_angle_rad: 0.0,
            has_last_angle: false,
            initial_angle_rad: 0.0,
            has_initial_angle: false,
        }
    }

    pub fn reset(&mut self) {
        *self = Self::new();
    }

    /// Marks that an initial dab was already stamped at `s = 0.0` (e.g. pointer-down dot) so the
    /// first segment integrates full phase `0 -> 1` before stamping its next dab instead of
    /// double-stamping `p0`. Idempotent across stationary press-and-swell updates.
    #[inline]
    pub fn mark_initial_dab_stamped(&mut self) {
        self.has_emitted_first = true;
        self.remainder_phase = 0.0;
    }

    /// Resamples `seg` using caller-provided dynamic step function `step_fn(point, angle_rad)`.
    pub fn resample_segment<F>(&mut self, seg: &CubicBezierSegment, mut step_fn: F) -> Vec<ResampledPoint>
    where
        F: FnMut(&StrokePoint, f64) -> f64,
    {
        self.resample_segment_with_arc(seg, |pt, angle_rad, _arc_dist| step_fn(pt, angle_rad))
    }

    /// Resamples `seg` by integrating dimensionless spacing phase `du = ds / step(s)` using
    /// adaptive Simpson/midpoint quadrature, emitting dabs at exact integer phase crossings.
    ///
    /// `step_fn(point, stroke_angle_rad, arc_distance)` receives the true live `arc_distance`
    /// along the stroke so taper, distance sensors, and elliptical projections stay exact.
    pub fn resample_segment_with_arc<F>(
        &mut self,
        seg: &CubicBezierSegment,
        mut step_fn: F,
    ) -> Vec<ResampledPoint>
    where
        F: FnMut(&StrokePoint, f64, f64) -> f64,
    {
        let chord = (seg.p3.x - seg.p0.x).hypot(seg.p3.y - seg.p0.y);
        let table_samples = ((chord / 2.0).ceil() as usize).clamp(12, 128);
        let table = ArcLengthTable::build(seg, table_samples);
        if table.total_length <= 1e-5 {
            return Vec::new();
        }

        let chord_angle = (seg.p3.y - seg.p0.y).atan2(seg.p3.x - seg.p0.x);
        let eval_sample = |s_local: f64, last_angle: f64, has_last: bool| -> (StrokePoint, f64) {
            let t = table.t_at_distance(s_local);
            let pt = seg.sample_point(t);
            let (_, _, tx, ty) = seg.eval_pos_tangent(t);
            let angle = if tx.hypot(ty) > 1e-5 {
                ty.atan2(tx)
            } else if has_last {
                last_angle
            } else {
                chord_angle
            };
            (pt, angle)
        };

        let mut out = Vec::new();
        let base_arc = self.total_arc_length;

        let (pt0, mut ang0) = eval_sample(0.0, self.last_angle_rad, self.has_last_angle);
        if !self.has_initial_angle {
            self.initial_angle_rad = ang0;
            self.has_initial_angle = true;
        }
        self.last_angle_rad = ang0;
        self.has_last_angle = true;

        let mut step0 = step_fn(&pt0, ang0, base_arc).max(0.25);

        // Emit initial dab at s = 0.0 ONLY when no initial dab has been stamped yet.
        if !self.has_emitted_first {
            out.push(ResampledPoint {
                point: pt0,
                angle_rad: ang0,
                arc_distance: base_arc,
                step_distance: step0,
            });
            self.has_emitted_first = true;
            self.remainder_phase = 0.0;
        }

        let mut s = 0.0f64;
        let mut phase = self.remainder_phase.clamp(0.0, 0.999_999);
        // Scale iteration ceiling and quadrature probe step with dab spacing so 4K/8K strokes
        // with huge brushes (500-2000px) do 4x-8x less CPU work with zero loss of spacing accuracy.
        let probe_cap = (table.total_length / 16.0).clamp(0.5, (step0 * 0.5).clamp(8.0, 64.0));
        let max_iters = ((table.total_length / 0.25).ceil() as usize)
            .saturating_mul(2)
            .clamp(8192, 131_072);
        let mut iters = 0usize;

        while s < table.total_length - 1e-6 && iters < max_iters {
            iters += 1;
            let need_phase = (1.0 - phase).max(1e-6);
            let ds = (step0 * need_phase)
                .min(probe_cap)
                .min(table.total_length - s);
            if ds <= 1e-7 {
                break;
            }

            let s_mid = s + ds * 0.5;
            let (pt_mid, ang_mid) = eval_sample(s_mid, ang0, true);
            let step_mid = step_fn(&pt_mid, ang_mid, base_arc + s_mid).max(0.25);

            let s1 = (s + ds).min(table.total_length);
            let (pt1, ang1) = eval_sample(s1, ang_mid, true);
            let step1 = step_fn(&pt1, ang1, base_arc + s1).max(0.25);

            // Simpson's quadrature for normalized phase increment: du = integral_{s}^{s1} ds' / step(s')
            let inv0 = 1.0 / step0;
            let inv_mid = 1.0 / step_mid;
            let inv1 = 1.0 / step1;
            let du = (ds / 6.0) * (inv0 + 4.0 * inv_mid + inv1);

            if phase + du >= 1.0 - 1e-9 {
                // Locate exact phase == 1.0 crossing via piecewise trapezoidal inversion on [0, 0.5, 1]
                let du_first = (ds * 0.25) * (inv0 + inv_mid);
                let frac = if phase + du_first >= 1.0 - 1e-9 {
                    let rem = (1.0 - phase).max(0.0);
                    0.5 * (rem / du_first.max(1e-9)).clamp(0.0, 1.0)
                } else {
                    let du_second = (du - du_first).max(1e-9);
                    let rem = (1.0 - phase - du_first).max(0.0);
                    0.5 + 0.5 * (rem / du_second).clamp(0.0, 1.0)
                };
                let s_hit = (s + ds * frac).min(table.total_length);
                let (pt_hit, ang_hit) = eval_sample(s_hit, ang0, true);
                let step_hit = step_fn(&pt_hit, ang_hit, base_arc + s_hit).max(0.25);

                self.last_angle_rad = ang_hit;
                self.has_last_angle = true;

                out.push(ResampledPoint {
                    point: pt_hit,
                    angle_rad: ang_hit,
                    arc_distance: base_arc + s_hit,
                    step_distance: step_hit,
                });

                // Advance state to hit point; prevent zero-progress infinite loops if s_hit == s
                s = s_hit.max(s + 1e-6);
                ang0 = ang_hit;
                step0 = step_hit;
                phase = 0.0;
            } else {
                phase += du;
                s = s1;
                ang0 = ang1;
                step0 = step1;
                self.last_angle_rad = ang1;
                self.has_last_angle = true;
            }
        }

        self.remainder_phase = phase.clamp(0.0, 0.999_999);
        self.total_arc_length += table.total_length;
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pt(x: f64, pressure: f32) -> StrokePoint {
        StrokePoint {
            x,
            y: 0.0,
            pressure,
            width: 20.0 * pressure,
            tilt_x: 0.0,
            tilt_y: 0.0,
            twist: 0.0,
            velocity: 1.0,
            timestamp_ms: x,
            is_corner: false,
        }
    }

    #[test]
    fn linear_segment_pressure_stays_exactly_linear() {
        let seg = CubicBezierSegment::linear(pt(0.0, 0.2), pt(10.0, 0.8));
        for i in 0..=10 {
            let t = i as f64 / 10.0;
            let p = seg.sample_point(t).pressure;
            assert!((p - (0.2 + 0.6 * t as f32)).abs() < 1e-5, "t={t} p={p}");
        }
    }

    #[test]
    fn spline_pressure_is_c1_across_knots_and_never_overshoots() {
        // Rising then falling pressure sampled 12 px apart (fast stroke).
        let pressures = [0.10f32, 0.30, 0.65, 0.90, 0.95, 0.70, 0.40, 0.20];
        let pts: Vec<StrokePoint> = pressures
            .iter()
            .enumerate()
            .map(|(i, &p)| pt(i as f64 * 12.0, p))
            .collect();
        let segs = polyline_to_bezier_segments(&pts, 0.0);
        for (i, seg) in segs.iter().enumerate() {
            let (lo, hi) = (
                pts[i].pressure.min(pts[i + 1].pressure),
                pts[i].pressure.max(pts[i + 1].pressure),
            );
            for k in 0..=32 {
                let p = seg.sample_point(k as f64 / 32.0).pressure;
                assert!(p >= lo - 1e-5 && p <= hi + 1e-5, "seg {i} overshoot p={p} [{lo},{hi}]");
            }
        }
        // Slope (per unit arc length) must match on both sides of each interior knot.
        let h = 1e-4;
        for i in 0..segs.len() - 1 {
            let (a, b) = (&segs[i], &segs[i + 1]);
            let len_a = (a.p3.x - a.p0.x).abs();
            let len_b = (b.p3.x - b.p0.x).abs();
            let left = (a.sample_point(1.0).pressure - a.sample_point(1.0 - h).pressure) as f64
                / (h * len_a);
            let right = (b.sample_point(h).pressure - b.sample_point(0.0).pressure) as f64
                / (h * len_b);
            assert!(
                (left - right).abs() < 2e-3,
                "pressure slope discontinuity at knot {}: {left} vs {right}",
                i + 1
            );
        }
    }
}
