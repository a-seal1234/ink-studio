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

// TASK-210 — web `.ink` serialize/open core logic. Pure Rust (no wasm types), so
// it compiles on every target: the wasm32 dispatch bindings in `commands.rs`/
// `inner.rs` call it, and the desktop-target unit tests below exercise the
// serialize→open round-trip where the wasm engine cannot be constructed.
pub mod storage;

// TASK-208 web collab parity (NET-1): pure arg/body parsing helpers, kept out of
// the wasm32-only bindings so their contracts are host-testable.
pub mod collab_args;

// Desktop test-only inclusion of the app slot module: `app.rs` itself is
// wasm-agnostic (RefCell slot + re-entrancy guards), so its semantics are
// unit-tested on the host target, where the wasm `EngineHandle` cannot be
// constructed. Not part of any shipped artifact.
#[cfg(all(test, not(target_arch = "wasm32")))]
#[path = "app.rs"]
mod app_reentrancy_test;