//! Narrow spike: real ink-engine painting engine on WASM/WebGPU.
//! Proves: WASM runs, WebGPU device created, engine renders strokes via requestAnimationFrame.

use wasm_bindgen::prelude::*;

mod renderer;

/// Print Rust panic messages to browser console.
#[wasm_bindgen(start)]
pub fn main() {
    console_error_panic_hook::set_once();
}

#[wasm_bindgen]
pub struct SpikeRenderer {
    inner: renderer::WasmRenderer,
}

/// Gets the device pixel ratio for CSS → physical pixel conversion.
fn device_pixel_ratio() -> f32 {
    web_sys::window()
        .map(|w| w.device_pixel_ratio() as f32)
        .unwrap_or(1.0)
}

#[wasm_bindgen]
impl SpikeRenderer {
    /// Async setup: creates the real ink-engine with a blank document.
    /// Resolves when ready to draw.
    pub fn init(canvas: web_sys::HtmlCanvasElement) -> js_sys::Promise {
        wasm_bindgen_futures::future_to_promise(async move {
            match renderer::WasmRenderer::new(canvas).await {
                Ok(r) => {
                    let boxed: Box<SpikeRenderer> = Box::new(SpikeRenderer { inner: r });
                    STORE.with(|s| *s.borrow_mut() = Some(boxed));
                    Ok(JsValue::UNDEFINED)
                }
                Err(e) => Err(JsValue::from_str(&e)),
            }
        })
    }

    /// Start a stroke at (x, y) with pressure [0..1] and tilt [-1..1].
    /// Coordinates are in CSS pixels; converted to physical pixels internally.
    pub fn pointer_down(x: f32, y: f32, pressure: f32, tilt: f32) {
        let dpr = device_pixel_ratio();
        with_renderer_mut(|r| r.pointer_down(x * dpr, y * dpr, pressure, tilt));
    }

    /// Continue the stroke to (x, y).
    pub fn pointer_move(x: f32, y: f32, pressure: f32, tilt: f32) {
        let dpr = device_pixel_ratio();
        with_renderer_mut(|r| r.pointer_move(x * dpr, y * dpr, pressure, tilt));
    }

    /// End the current stroke.
    pub fn pointer_up() {
        with_renderer_mut(|r| r.pointer_up());
    }

    /// Render one frame (call from requestAnimationFrame).
    pub fn tick() {
        with_renderer_mut(|r| r.tick());
    }

    /// GPU adapter name (for HUD).
    pub fn get_adapter_name() -> String {
        with_renderer(|r| r.adapter_name.clone())
    }

    /// Adapter's max_sampled_textures_per_shader_stage (for HUD).
    pub fn get_max_sampled_textures() -> u32 {
        with_renderer(|r| r.max_sampled_textures)
    }

    /// Last present error (for HUD debugging).
    pub fn get_render_error() -> String {
        with_renderer(|r| r.last_present_error.clone().unwrap_or_default())
    }

    /// Last compute pass dab count (for HUD debugging).
    pub fn get_last_compute_dabs() -> u32 {
        with_renderer(|r| r.last_compute_dabs as u32)
    }

    /// Last uncaptured GPU error (for HUD debugging).
    pub fn get_gpu_error() -> String {
        renderer::get_gpu_error()
    }

    /// Frame time in milliseconds (for HUD).
    pub fn get_frame_time_ms() -> f32 {
        with_renderer(|r| r.last_frame_time_ms)
    }

    /// A: samples pushed from JS to Rust (for HUD debugging).
    pub fn get_samples_pushed() -> u64 {
        with_renderer(|r| r.samples_pushed)
    }

    /// B: samples drained by EngineCore (for HUD debugging).
    pub fn get_samples_drained() -> u64 {
        with_renderer(|r| r.samples_drained)
    }

    /// D: compute shader dispatches (for HUD debugging).
    pub fn get_compute_dispatches() -> u64 {
        with_renderer(|r| r.compute_dispatches)
    }

    /// true = compute rasterizer path (opacity 0.85 + pressure opacity),
    /// false = HW render-pass dab path (opacity 1.0).
    pub fn set_brush_mode(compute: bool) {
        with_renderer_mut(|r| r.set_brush_mode(compute));
    }

}

// --- Global renderer store (single-threaded wasm) ---

use std::cell::RefCell;

thread_local! {
    static STORE: RefCell<Option<Box<SpikeRenderer>>> = const { RefCell::new(None) };
}

fn with_renderer_mut(f: impl FnOnce(&mut renderer::WasmRenderer)) {
    STORE.with(|s| {
        let mut guard = s.borrow_mut();
        if let Some(ref mut r) = *guard {
            f(&mut r.inner);
        }
    });
}

fn with_renderer<T: Default>(f: impl FnOnce(&renderer::WasmRenderer) -> T) -> T {
    STORE.with(|s| {
        let guard = s.borrow();
        if let Some(ref r) = *guard {
            f(&r.inner)
        } else {
            T::default()
        }
    })
}