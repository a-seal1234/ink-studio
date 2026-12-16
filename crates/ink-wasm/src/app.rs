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
    /// Doc id created by `EngineHandle::spawn_wasm` ("wasm-doc").
    pub doc_id: String,
    pub frames: u64,
}

thread_local! {
    static APP: RefCell<Option<WasmApp>> = const { RefCell::new(None) };
    /// Input rings live in their OWN slot (tablet cascade follow-up): pen/touch
    /// sample pushes then never contend with `tick()`/`dispatch_command()`
    /// borrows of the app slot, and a panic inside a push — which cannot unwind
    /// on wasm32 and permanently poisons whichever slot held a `RefMut` — can
    /// no longer wedge the engine handle / command path.
    static PRODUCERS: RefCell<Option<InputProducers>> = const { RefCell::new(None) };
}

pub fn set_app(app: WasmApp) {
    APP.with(|a| *a.borrow_mut() = Some(app));
}

pub fn set_producers(producers: InputProducers) {
    PRODUCERS.with(|p| *p.borrow_mut() = Some(producers));
}

/// Run `f` against the input producers slot.
pub fn with_producers<T>(f: impl FnOnce(&mut InputProducers) -> T) -> Option<T> {
    PRODUCERS.with(|p| slot_with(p, f))
}

/// Like [`with_producers`], but skips safely when the slot is borrowed — or
/// poisoned by a prior non-unwinding panic (wasm32) — instead of panicking.
pub fn try_with_producers<T>(f: impl FnOnce(&mut InputProducers) -> T) -> Option<T> {
    PRODUCERS.with(|p| slot_try_with(p, f))
}

/// Run `f` against the initialized app slot; `None` when `init_app` has not run (or failed).
///
/// # Re-entrancy contract
///
/// `f` must never call back into this crate's JS-facing entry points (or any
/// other code that touches `APP`): the slot borrow is held for the whole call,
/// and a re-entrant `borrow_mut` panics with "RefCell already borrowed" — which
/// on wasm32 kills the frame and surfaces as a dead engine. Event dispatch to
/// JS listeners happens OUTSIDE the borrow (see `inner::tick`); this helper is
/// for pure Rust work only.
pub fn with_app<T>(f: impl FnOnce(&mut WasmApp) -> T) -> Option<T> {
    APP.with(|a| slot_with(a, f))
}

/// Like [`with_app`], but returns `None` instead of panicking when the slot is
/// already borrowed (a re-entrant call arriving from JS during an event
/// dispatch). Callers skip the frame/call safely.
pub fn try_with_app<T>(f: impl FnOnce(&mut WasmApp) -> T) -> Option<T> {
    APP.with(|a| slot_try_with(a, f))
}

/// Generic slot guard used by `with_app`/`try_with_app` — split out so the
/// re-entrancy semantics are unit-testable on the desktop target (the wasm
/// `EngineHandle` cannot be constructed there).
pub(crate) fn slot_with<T, R>(slot: &RefCell<Option<T>>, f: impl FnOnce(&mut T) -> R) -> Option<R> {
    let mut guard = slot.borrow_mut();
    guard.as_mut().map(f)
}

pub(crate) fn slot_try_with<T, R>(slot: &RefCell<Option<T>>, f: impl FnOnce(&mut T) -> R) -> Option<R> {
    match slot.try_borrow_mut() {
        Ok(mut guard) => guard.as_mut().map(f),
        // Already borrowed → re-entrant call: skip instead of panicking.
        Err(_) => None,
    }
}

#[cfg(test)]
mod tests {
    use super::{slot_try_with, slot_with};
    use std::cell::RefCell;

    #[test]
    fn slot_with_runs_on_present_and_skips_on_empty() {
        let slot: RefCell<Option<u32>> = RefCell::new(Some(7));
        assert_eq!(slot_with(&slot, |v| *v + 1), Some(8));
        let empty: RefCell<Option<u32>> = RefCell::new(None);
        assert_eq!(slot_with(&empty, |v| *v), None);
    }

    #[test]
    fn slot_try_with_skips_instead_of_panicking_when_borrowed() {
        // The tablet repro: a re-entrant borrow while the slot is held used to
        // panic with "RefCell already borrowed" and kill the wasm frame.
        let slot: RefCell<Option<u32>> = RefCell::new(Some(1));
        {
            let _guard = slot.borrow_mut();
            assert_eq!(slot_try_with(&slot, |v| *v + 1), None);
        }
        // After the outer borrow drops, the slot is usable again.
        assert_eq!(slot_try_with(&slot, |v| *v + 1), Some(2));
    }

    #[test]
    fn reentrant_listener_pattern_survives_dispatch_phase() {
        // Mimics the fixed tick(): phase 1 collects under the borrow, phase 2
        // "dispatches to JS" — a listener re-entering the slot during dispatch
        // must succeed because the borrow was dropped before dispatch.
        let slot: RefCell<Option<Vec<u32>>> = RefCell::new(Some(vec![]));
        let collected = slot_with(&slot, |v| {
            v.push(1);
            v.clone()
        });
        assert_eq!(collected, Some(vec![1]));
        let listener_result = slot_try_with(&slot, |v| {
            v.push(2); // listener mutates state during "dispatch"
            v.len()
        });
        assert_eq!(listener_result, Some(2));
    }
}