//! Real ink-engine renderer on WASM: EngineHandle + EngineCore driven by requestAnimationFrame.
//! Replaces the self-contained compute-shader brush with the actual ink-engine painting engine.

use ink_engine::ring::InputProducers;
use ink_engine::types::{NativeInputSample, WasmCanvas};
use ink_engine::{EngineConfig, EngineHandle};
use std::cell::RefCell;

// Thread-local GPU error store for HUD display.
thread_local! {
    static GPU_ERROR: RefCell<Option<String>> = const { RefCell::new(None) };
}

/// Returns the last uncaptured GPU error (for HUD debugging).
pub fn get_gpu_error() -> String {
    GPU_ERROR.with(|e| e.borrow().clone().unwrap_or_default())
}

pub struct WasmRenderer {
    pub engine: EngineHandle,
    pub producers: InputProducers,
    pub adapter_name: String,
    pub max_sampled_textures: u32,
    pub last_frame_time_ms: f32,
    pub last_present_error: Option<String>,
    pub last_compute_dabs: usize,
    /// A: samples pushed from JS to Rust
    pub samples_pushed: u64,
    /// B: samples drained by EngineCore
    pub samples_drained: u64,
    /// D: compute shader dispatches
    pub compute_dispatches: u64,
}

impl WasmRenderer {
    /// Async setup: creates the engine with a blank document and initial brush.
    pub async fn new(canvas: web_sys::HtmlCanvasElement) -> Result<Self, String> {
        let width = canvas.width().max(1) as u32;
        let height = canvas.height().max(1) as u32;

        let wasm_canvas = WasmCanvas(canvas);
        let config = EngineConfig {
            doc_width: width,
            doc_height: height,
            ..Default::default()
        };

        let (engine, producers) = EngineHandle::spawn_wasm(wasm_canvas, config).await?;

        // Set the viewport so the engine knows the document/canvas size.
        engine.send_command(ink_engine::types::EngineCommand::SetViewport(
            ink_engine::types::ViewportRect {
                x_px: 0,
                y_px: 0,
                width_px: width,
                height_px: height,
                dpr: 1.0,
            },
        ));
        // Mark the canvas as visible so stroke capture is not blocked.
        engine.send_command(ink_engine::types::EngineCommand::SetVisible(true));
        // Center the document: the compositor's present convention maps the doc center
        // to `pan`, so the default pan=(0,0) would show only the top-left quadrant of
        // the document. pan = viewport center puts the whole artboard on screen 1:1.
        engine.send_command(ink_engine::types::EngineCommand::SetCamera(
            ink_engine::types::CameraState {
                pan_x: width as f32 * 0.5,
                pan_y: height as f32 * 0.5,
                ..Default::default()
            },
        ));

        let diagnostics = engine.diagnostics();

        let mut r = Self {
            engine,
            producers,
            adapter_name: diagnostics.adapter_name,
            max_sampled_textures: 16, // WebGPU spec minimum
            last_frame_time_ms: 0.0,
            last_present_error: None,
            last_compute_dabs: 0,
            samples_pushed: 0,
            samples_drained: 0,
            compute_dispatches: 0,
        };
        r.set_brush_mode(false); // default: HW render-pass dab path
        Ok(r)
    }

    /// Switches the active brush between the HW render-pass dab path (`compute=false`,
    /// opacity 1.0) and the compute rasterizer path (`compute=true`, opacity 0.85 +
    /// pressure-modulated opacity ceiling).
    pub fn set_brush_mode(&mut self, compute: bool) {
        let mut bp = ink_engine::types::BrushParams::default();
        bp.size = 24.0;
        bp.color = [0.8, 0.1, 0.1, 1.0];
        if compute {
            bp.opacity = 0.85;
            bp.use_pressure_opacity = true;
        } else {
            bp.opacity = 1.0;
            bp.use_pressure_opacity = false;
        }
        self.engine
            .send_command(ink_engine::types::EngineCommand::SetBrushParams(bp));
    }

    /// Push a pen sample to the engine's tablet ring buffer.
    fn push_sample(&mut self, phys_x: f32, phys_y: f32, pressure: f32, tilt: f32, phase: u8) {
        let sample = NativeInputSample {
            phys_x,
            phys_y,
            pressure,
            tilt_x: tilt,
            tilt_y: 0.0,
            twist: 0.0,
            timestamp_ms: 0.0,
            buttons: if phase == 1 { 1 } else { 0 },
            phase,
            backend: 3, // mouse
        };
        let _ = self.producers.wintab.push(sample);
        self.samples_pushed += 1;
    }

    pub fn pointer_down(&mut self, x: f32, y: f32, pressure: f32, tilt: f32) {
        self.push_sample(x, y, pressure, tilt, 1); // phase=down
    }

    pub fn pointer_move(&mut self, x: f32, y: f32, pressure: f32, tilt: f32) {
        self.push_sample(x, y, pressure, tilt, 2); // phase=move/drag
    }

    pub fn pointer_up(&mut self) {
        self.push_sample(0.0, 0.0, 0.0, 0.0, 3); // phase=up
    }

    /// Render one frame (call from requestAnimationFrame).
    pub fn tick(&mut self) {
        let _ = self.engine.step();
        let diag = self.engine.diagnostics();
        self.last_frame_time_ms = diag.frame_time_ms;
        self.last_compute_dabs = diag.active_stroke_dabs as usize;
        self.samples_drained = diag.samples_drained;
        self.compute_dispatches = diag.compute_dispatches;
    }
}