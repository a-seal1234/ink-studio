//! TASK-208 — command mapping: `native_engine_*` (Tauri IPC names) → WASM engine ops.
//!
//! Phase A scope: the Core Drawing backbone needed to prove the full loop on Web
//! (viewport/camera/visible, stroke samples, undo/redo, layers, doc state, brush config).
//! Replicates `src-tauri/src/native_docs.rs` + `native_engine.rs` handler logic against
//! `EngineHandle::documents()` (the same shared `DocumentManager` the native path uses).
//! Commands outside this scope return a clear "not wired" error; the TS transport
//! (phase B) maps them to no-op stubs per the TASK-208 design rules.

use crate::app::WasmApp;
use ink_engine::types::{CameraState, EngineCommand, NativeInputSample, ViewportRect};
use serde_json::{json, Value};

fn f32_arg(args: &Value, key: &str, default: f32) -> f32 {
    args.get(key).and_then(Value::as_f64).unwrap_or(default as f64) as f32
}
fn u32_arg(args: &Value, key: &str, default: u32) -> u32 {
    args.get(key).and_then(Value::as_u64).unwrap_or(default as u64) as u32
}
fn i32_arg(args: &Value, key: &str, default: i32) -> i32 {
    args.get(key).and_then(Value::as_i64).unwrap_or(default as i64) as i32
}
fn str_arg(args: &Value, key: &str) -> Option<String> {
    args.get(key).and_then(Value::as_str).map(|s| s.to_string())
}
fn bool_arg(args: &Value, key: &str, default: bool) -> bool {
    args.get(key).and_then(Value::as_bool).unwrap_or(default)
}

fn doc_id_of(app: &WasmApp, args: &Value) -> String {
    str_arg(args, "docId").unwrap_or_else(|| app.doc_id.clone())
}

/// Snapshot the document meta (or None when the doc is gone) as JSON.
fn doc_state_json(app: &WasmApp, doc_id: &str) -> Result<Value, String> {
    let docs = app.handle.documents();
    let mgr = docs.read();
    let Some(doc) = mgr.get_document(doc_id).or_else(|| mgr.active_document()) else {
        return Err(format!("Document not found: {doc_id}"));
    };
    serde_json::to_value(doc.snapshot_meta()).map_err(|e| e.to_string())
}

/// barrier-flush → mutate → sync, mirroring native_docs::undo/redo.
fn history_mutation(app: &mut WasmApp, args: &Value, redo: bool) -> Result<Value, String> {
    let doc_id = doc_id_of(app, args);
    app.handle.barrier_flush_active_stroke(true);
    let result = {
        let docs = app.handle.documents();
        let mut mgr = docs.write();
        let scratch = std::sync::Arc::clone(mgr.scratch_backend());
        let doc = mgr
            .get_document_mut(&doc_id)
            .ok_or_else(|| format!("Document not found: {doc_id}"))?;
        let _change = if redo {
            doc.redo_with_scratch(Some(scratch.as_ref()))
        } else {
            doc.undo_with_scratch(Some(scratch.as_ref()))
        };
        // Phase A: simplified result — phase B aligns with src-tauri's
        // NativeHistoryMutationResult shape (doc/dimensionsChanged/layersChanged/changedTiles).
        json!({
            "ok": true,
            "doc": serde_json::to_value(doc.snapshot_meta()).map_err(|e| e.to_string())?,
        })
    };
    app.handle.send_command(EngineCommand::SyncActiveDocument);
    Ok(result)
}

pub fn dispatch(app: &mut WasmApp, cmd: &str, args: Value) -> Result<Value, String> {
    match cmd {
        // ---- viewport / camera / visibility (EngineCommand) ----
        "native_engine_set_viewport" => {
            let vp = ViewportRect {
                x_px: i32_arg(&args, "xPx", 0),
                y_px: i32_arg(&args, "yPx", 0),
                width_px: u32_arg(&args, "widthPx", 1),
                height_px: u32_arg(&args, "heightPx", 1),
                dpr: f32_arg(&args, "dpr", 1.0),
            };
            app.handle.send_command(EngineCommand::SetViewport(vp));
            Ok(json!(null))
        }
        "native_engine_set_camera" => {
            let cam = CameraState {
                pan_x: f32_arg(&args, "panX", 0.0),
                pan_y: f32_arg(&args, "panY", 0.0),
                zoom: f32_arg(&args, "zoom", 1.0),
                rotation: f32_arg(&args, "rotation", 0.0),
                flip_x: bool_arg(&args, "flipX", false),
                flip_y: bool_arg(&args, "flipY", false),
            };
            app.handle.send_command(EngineCommand::SetCamera(cam));
            Ok(json!(null))
        }
        "native_engine_set_visible" => {
            app.handle
                .send_command(EngineCommand::SetVisible(bool_arg(&args, "visible", true)));
            Ok(json!(null))
        }
        "native_engine_set_occluded_rects" => {
            // Web has no native occluder rects; accept-and-ignore keeps React quiet.
            Ok(json!(null))
        }

        // ---- history ----
        "native_engine_undo" => history_mutation(app, &args, false),
        "native_engine_redo" => history_mutation(app, &args, true),

        // ---- document state queries ----
        "native_engine_get_document_state" => {
            let doc_id = doc_id_of(app, &args);
            doc_state_json(app, &doc_id)
        }
        "native_engine_get_status" | "native_engine_get_diagnostics" => {
            serde_json::to_value(app.handle.diagnostics()).map_err(|e| e.to_string())
        }
        "native_engine_is_active" => Ok(json!(true)),
        "native_engine_is_stroke_active" => Ok(json!(app.handle.is_stroke_active())),

        // ---- layers ----
        "native_engine_add_layer" => {
            let doc_id = doc_id_of(app, &args);
            let meta: ink_engine::document::types::LayerNodeMeta =
                serde_json::from_value(args.get("meta").cloned().unwrap_or(Value::Null))
                    .map_err(|e| format!("add_layer meta: {e}"))?;
            let insert_index = args.get("insertIndex").and_then(Value::as_u64).map(|i| i as usize);
            let record_history = bool_arg(&args, "recordHistory", true);
            app.handle.barrier_flush_active_stroke(true);
            let result = {
                let docs = app.handle.documents();
                let mut mgr = docs.write();
                let doc = mgr
                    .get_document_mut(&doc_id)
                    .ok_or_else(|| format!("Document not found: {doc_id}"))?;
                doc.add_layer(meta, insert_index, true, record_history);
                serde_json::to_value(doc.snapshot_meta()).map_err(|e| e.to_string())?
            };
            app.handle.send_command(EngineCommand::SyncActiveDocument);
            Ok(result)
        }
        "native_engine_set_active_layer" => {
            let doc_id = doc_id_of(app, &args);
            let layer_id = str_arg(&args, "layerId");
            app.handle.barrier_flush_active_stroke(true);
            let changed = {
                let docs = app.handle.documents();
                let mut mgr = docs.write();
                let doc = mgr
                    .get_document_mut(&doc_id)
                    .ok_or_else(|| format!("Document not found: {doc_id}"))?;
                doc.set_active_layer(layer_id)
            };
            if changed {
                app.handle.send_command(EngineCommand::SyncActiveDocument);
            }
            Ok(json!(null))
        }
        "native_engine_clear_layer" => {
            let doc_id = doc_id_of(app, &args);
            let layer_id = str_arg(&args, "layerId").ok_or("layerId required")?;
            let record_history = bool_arg(&args, "recordHistory", true);
            app.handle.barrier_flush_active_stroke(true);
            let result = {
                let docs = app.handle.documents();
                let mut mgr = docs.write();
                let doc = mgr
                    .get_document_mut(&doc_id)
                    .ok_or_else(|| format!("Document not found: {doc_id}"))?;
                doc.clear_layer(&layer_id, record_history)
                    .map_err(|e| e.to_string())?;
                serde_json::to_value(doc.snapshot_meta()).map_err(|e| e.to_string())?
            };
            app.handle.send_command(EngineCommand::SyncActiveDocument);
            Ok(result)
        }

        // ---- canvas ----
        "native_engine_clear_canvas" => {
            app.handle.send_command(EngineCommand::ClearCanvas);
            Ok(json!(null))
        }
        "native_engine_set_background_color" => {
            let doc_id = doc_id_of(app, &args);
            let layer_id = str_arg(&args, "layerId").ok_or("layerId required")?;
            let hex = str_arg(&args, "hex").ok_or("hex required")?;
            let record_history = bool_arg(&args, "recordHistory", true);
            app.handle.barrier_flush_active_stroke(true);
            let result = {
                let docs = app.handle.documents();
                let mut mgr = docs.write();
                let doc = mgr
                    .get_document_mut(&doc_id)
                    .ok_or_else(|| format!("Document not found: {doc_id}"))?;
                // Collab probe/finish is native-only → skipped on Web (TASK-208 stub).
                doc.set_background_color(&layer_id, &hex, record_history)
                    .map_err(|e| e.to_string())?;
                serde_json::to_value(doc.snapshot_meta()).map_err(|e| e.to_string())?
            };
            app.handle.send_command(EngineCommand::SyncActiveDocument);
            Ok(result)
        }

        // ---- brush / cursor / config (EngineCommand typed payloads) ----
        "native_engine_set_brush" => {
            let params: ink_engine::types::BrushParams =
                serde_json::from_value(args.get("params").cloned().unwrap_or(Value::Null))
                    .map_err(|e| format!("set_brush params: {e}"))?;
            app.handle.send_command(EngineCommand::SetBrushParams(params));
            Ok(json!(null))
        }
        "native_engine_set_full_brush" => {
            let cfg: Box<ink_engine::brush::NativeBrushConfig> =
                serde_json::from_value(args.get("config").cloned().unwrap_or(Value::Null))
                    .map_err(|e| format!("set_full_brush config: {e}"))?;
            app.handle.send_command(EngineCommand::SetFullBrushConfig(cfg));
            Ok(json!(null))
        }
        "native_engine_set_cursor" | "native_engine_set_cursor_shape" => {
            // Cursor config commands carry Web-relevant fields; phase B wires the exact
            // payload — phase A accepts and ignores so the UI never hard-fails.
            Ok(json!(null))
        }

        // ---- misc engine commands ----
        "native_engine_sync_active_document" => {
            app.handle.send_command(EngineCommand::SyncActiveDocument);
            Ok(json!(null))
        }
        "native_engine_invalidate_compositor_cache" => {
            app.handle.send_command(EngineCommand::InvalidateCompositorCache);
            Ok(json!(null))
        }
        "native_engine_flush_gpu_pool" => {
            app.handle.send_command(EngineCommand::FlushGpuPool);
            Ok(json!(null))
        }
        "native_engine_sync_document" => {
            app.handle.send_command(EngineCommand::SyncActiveDocument);
            Ok(json!(null))
        }

        _ => Err(format!(
            "ink-wasm: command '{cmd}' not wired yet (TASK-208 phase A scope)"
        )),
    }
}

/// Parse a JS sample array (camelCase, same shape as the bridge's
/// `NativeWebviewPenSample`/`NativeWebviewTouchSample`) into engine samples.
pub fn parse_pen_samples(samples: &Value) -> Result<Vec<NativeInputSample>, String> {
    let arr = samples.as_array().ok_or("samples must be an array")?;
    let mut out = Vec::with_capacity(arr.len());
    for s in arr {
        out.push(NativeInputSample {
            phys_x: f32_arg(s, "physX", 0.0),
            phys_y: f32_arg(s, "physY", 0.0),
            pressure: f32_arg(s, "pressure", 0.5),
            tilt_x: f32_arg(s, "tiltX", 0.0),
            tilt_y: f32_arg(s, "tiltY", 0.0),
            twist: f32_arg(s, "twist", 0.0),
            timestamp_ms: s
                .get("timestampMs")
                .and_then(Value::as_f64)
                .unwrap_or(0.0),
            buttons: if s.get("phase").and_then(Value::as_u64) == Some(1) { 1 } else { 0 },
            phase: s.get("phase").and_then(Value::as_u64).unwrap_or(2) as u8,
            backend: 3, // WebView pointer (mouse/pen) — same ring/backend the TASK-207 spike proved
        });
    }
    Ok(out)
}

pub fn parse_touch_samples(samples: &Value) -> Result<Vec<NativeInputSample>, String> {
    let arr = samples.as_array().ok_or("samples must be an array")?;
    let mut out = Vec::with_capacity(arr.len());
    for s in arr {
        out.push(NativeInputSample {
            phys_x: f32_arg(s, "physX", 0.0),
            phys_y: f32_arg(s, "physY", 0.0),
            pressure: f32_arg(s, "pressure", 0.5),
            tilt_x: 0.0,
            tilt_y: 0.0,
            twist: 0.0,
            timestamp_ms: s
                .get("timestampMs")
                .and_then(Value::as_f64)
                .unwrap_or(0.0),
            buttons: 1,
            phase: s.get("phase").and_then(Value::as_u64).unwrap_or(2) as u8,
            // WebView finger touch → winink ring, backend 4 (mirrors the native bridge).
            backend: 4,
        });
    }
    Ok(out)
}