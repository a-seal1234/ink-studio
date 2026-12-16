//! TASK-208 — engine event drain: `EngineEvent` → `native-engine://*` CustomEvents.
//!
//! Payload structs replicate the src-tauri `Native*Payload` shapes field-for-field
//! (camelCase serde) so React's existing event parsing works unchanged on Web.
//! Collab / auto-created-cel events are native-only groups → not emitted (TASK-208 stub).

use ink_engine::types::EngineEvent;
use serde::Serialize;
use serde_json::{json, Value};
use wasm_bindgen::prelude::*;
use wasm_bindgen::JsCast;

// ---- payload replicas (src-tauri/src/native_engine.rs shapes) ----

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct NativeCameraEventPayload {
    pan_x: f32,
    pan_y: f32,
    zoom: f32,
    rotation: f32,
    flip_x: bool,
    flip_y: bool,
    commit: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct NativePointerStatPayload {
    doc_x: Option<i32>,
    doc_y: Option<i32>,
    pressure: f32,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct NativeHistoryEventPayload {
    doc_id: String,
    history: ink_engine::history::HistoryStateSnapshot,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct NativeThumbnailsEventPayload {
    doc_id: String,
    updates: Vec<ink_engine::types::ThumbnailUpdate>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct NativeStrokeCommittedEventPayload {
    doc_id: String,
    layer_id: String,
    entry_id: String,
    dirty_rect: ink_engine::tiles::RectI32,
    history: ink_engine::history::HistoryStateSnapshot,
    points: Vec<ink_engine::stroke::CommittedStrokePoint>,
    stroke_id: String,
    is_mask: bool,
    touched_coords: Vec<ink_engine::tiles::TileCoord>,
    #[serde(skip_serializing_if = "Option::is_none")]
    collab_capture_id: Option<u64>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct NativeSelectionChangedPayload {
    doc_id: String,
    selection: ink_engine::selection::SelectionMetaSnapshot,
}

// ---- dispatch ----

/// Emit a `native-engine://*` CustomEvent on `window` with a JSON-object detail.
/// Built via `js_sys::Reflect` (web-sys' CustomEvent init dict is not exposed as a type).
/// Detail crosses the boundary as a JSON string round-trip (`serde_json` → `JSON.parse`)
/// — `serde_wasm_bindgen::to_value` on `serde_json::Value` yields an empty object here.
pub fn emit(name: &str, payload: &impl Serialize) {
    let Some(window) = web_sys::window() else { return };
    let Ok(json_str) = serde_json::to_string(payload) else { return };
    let Ok(detail) = js_sys::JSON::parse(&json_str) else { return };
    let init = js_sys::Object::new();
    if js_sys::Reflect::set(&init, &JsValue::from_str("detail"), &detail).is_err() {
        return;
    }
    let Ok(ctor_val) = js_sys::Reflect::get(&window, &JsValue::from_str("CustomEvent")) else {
        return;
    };
    let Ok(ctor) = ctor_val.dyn_into::<js_sys::Function>() else {
        return;
    };
    let args = js_sys::Array::new();
    args.push(&JsValue::from_str(name));
    args.push(&init);
    if let Ok(evt) = js_sys::Reflect::construct(&ctor, &args) {
        if let Ok(evt) = evt.dyn_into::<web_sys::Event>() {
            let _ = window.dispatch_event(&evt);
        }
    }
}

/// Emit the engine-ready event (TASK-208: replaces the Tauri `native-engine://ready`
/// that gates `cachedNativeActive` in nativeEngineBridge.ts).
pub fn emit_ready(doc_id: &str) {
    emit("native-engine://ready", &json!({ "docId": doc_id }));
}

/// Drain every pending engine event into a Vec WITHOUT touching JS.
///
/// Collecting (rather than emitting inline) is what keeps the app-slot borrow
/// free while JS listeners run: `inner::tick` drains under the borrow, drops
/// it, and only then calls [`dispatch_events`]. Emitting from inside the
/// borrow made synchronous `native-engine://*` listeners re-enter wasm
/// (`dispatch_command` etc.) and panic with "RefCell already borrowed".
pub fn drain_events(app: &mut super::app::WasmApp) -> Vec<EngineEvent> {
    let mut out = Vec::new();
    loop {
        match app.handle.events().try_recv() {
            Ok(evt) => out.push(evt),
            // Empty (nothing pending) or Disconnected (engine gone) — stop.
            Err(_) => break,
        }
    }
    out
}

/// Dispatch collected events to `window` as `native-engine://*` CustomEvents.
/// MUST be called with no app-slot borrow held (listeners re-enter wasm).
pub fn dispatch_events(events: &[EngineEvent]) {
    for evt in events {
        dispatch_event(evt);
    }
}

/// Drain every pending engine event into the DOM. Returns the number emitted.
///
/// Prefer [`drain_events`] + [`dispatch_events`] around a borrow boundary;
/// this convenience variant is only safe outside any `with_app` borrow.
pub fn drain(app: &mut super::app::WasmApp) -> usize {
    let events = drain_events(app);
    dispatch_events(&events);
    events.len()
}

fn dispatch_event(evt: &EngineEvent) {
    match evt {
        EngineEvent::CameraChanged { camera, commit } => {
            emit(
                "native-engine://camera",
                &NativeCameraEventPayload {
                    pan_x: camera.pan_x,
                    pan_y: camera.pan_y,
                    zoom: camera.zoom,
                    rotation: camera.rotation,
                    flip_x: camera.flip_x,
                    flip_y: camera.flip_y,
                    commit: *commit,
                },
            );
        }
        EngineEvent::Diagnostics(diag) => {
            emit("native-engine://diagnostics", diag);
        }
        EngineEvent::PointerStat { doc_x, doc_y, pressure } => {
            emit(
                "native-engine://pointer-stat",
                &NativePointerStatPayload {
                    doc_x: *doc_x,
                    doc_y: *doc_y,
                    pressure: *pressure,
                },
            );
        }
        EngineEvent::HistoryChanged { doc_id, history } => {
            emit(
                "native-engine://history",
                &NativeHistoryEventPayload {
                    doc_id: doc_id.clone(),
                    history: history.clone(),
                },
            );
        }
        EngineEvent::ThumbnailsUpdated { doc_id, updates } => {
            emit(
                "native-engine://thumbnails",
                &NativeThumbnailsEventPayload {
                    doc_id: doc_id.clone(),
                    updates: updates.clone(),
                },
            );
        }
        EngineEvent::StrokeCommitted {
            doc_id,
            layer_id,
            entry_id,
            dirty_rect,
            history,
            points,
            stroke_id,
            is_mask,
            touched_coords,
            collab_capture_id,
        } => {
            emit(
                "native-engine://stroke-committed",
                &NativeStrokeCommittedEventPayload {
                    doc_id: doc_id.clone(),
                    layer_id: layer_id.clone(),
                    entry_id: entry_id.clone(),
                    dirty_rect: *dirty_rect,
                    history: history.clone(),
                    points: points.clone(),
                    stroke_id: stroke_id.clone(),
                    is_mask: *is_mask,
                    touched_coords: touched_coords.clone(),
                    collab_capture_id: *collab_capture_id,
                },
            );
        }
        EngineEvent::SelectionChanged { doc_id, selection } => {
            emit(
                "native-engine://selection-changed",
                &NativeSelectionChangedPayload {
                    doc_id: doc_id.clone(),
                    selection: selection.clone(),
                },
            );
        }
        EngineEvent::ViewportInvalidated => {
            emit("native-engine://viewport-invalidated", &Value::Null);
        }
        EngineEvent::DeviceRecovered => {
            emit("native-engine://device-recovered", &Value::Null);
        }
        EngineEvent::BrushTexturesEvicted(hashes) => {
            if !hashes.is_empty() {
                emit("native-engine://brush-textures-evicted", hashes);
            }
        }
        EngineEvent::EngineCrashed { message } => {
            emit("native-engine://engine-crashed", &json!({ "message": message }));
        }
        // Native-only / animation groups — TASK-208 stub (no Web consumers yet):
        EngineEvent::CollabLiveStrokeStart { .. }
        | EngineEvent::CollabLiveStrokeChunk { .. }
        | EngineEvent::CollabLiveStrokeCancel { .. }
        | EngineEvent::AutoCreatedCel { .. } => {}
    }
}