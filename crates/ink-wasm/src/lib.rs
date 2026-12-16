//! TASK-208 — WASM app bindings for the Ink Studio React UI.
//!
//! This crate is **web-only** (wasm32): it binds the `ink-engine` to the React
//! web target via wasm-bindgen. On non-wasm targets it compiles to an empty
//! library so workspace-wide desktop/Android `cargo check`s stay green — the
//! native Tauri builds never link this crate (they use `src-tauri` + the engine
//! directly).
//!
//! The wasm32 implementation lives in `inner.rs`; see there for the JS surface
//! (`init_app` / `tick` / `dispatch_command` / `push_*_samples*`).

#[cfg(target_arch = "wasm32")]
mod inner;

#[cfg(target_arch = "wasm32")]
pub use inner::*;