//! TASK-208 — WASM app state for the Ink Studio React UI.
//!
//! Single-threaded wasm: one global app slot (handle + input producers + active doc id),
//! driven from JS via `init_app` / `tick` / `dispatch_command` / `push_*_samples`.
//! The TASK-207 spike (`ink-wasm-spike`) is a separate harness and is NOT touched.

use ink_engine::ring::InputProducers;
use ink_engine::EngineHandle;
use std::cell::RefCell;

pub struct WasmApp {
    pub handle: EngineHandle,
    pub producers: InputProducers,
    /// Doc id created by `EngineHandle::spawn_wasm` ("wasm-doc").
    pub doc_id: String,
    pub frames: u64,
}

thread_local! {
    static APP: RefCell<Option<WasmApp>> = const { RefCell::new(None) };
}

pub fn set_app(app: WasmApp) {
    APP.with(|a| *a.borrow_mut() = Some(app));
}

/// Run `f` against the initialized app; `None` when `init_app` has not run (or failed).
pub fn with_app<T>(f: impl FnOnce(&mut WasmApp) -> T) -> Option<T> {
    APP.with(|a| {
        let mut guard = a.borrow_mut();
        guard.as_mut().map(f)
    })
}