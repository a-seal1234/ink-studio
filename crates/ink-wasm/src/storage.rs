//! TASK-210 — web `.ink` serialize/open core logic (pure Rust, no wasm types).
//!
//! These are the document-manager-level operations behind the two thin
//! `ink-wasm` dispatch bindings the web build uses for full-fidelity persistence:
//!
//!   - [`serialize_ink_from_manager`]  → `.ink` v2 ZIP bytes (web save path)
//!   - [`open_ink_bytes_from_manager`] → parse + insert/activate (web open path)
//!
//! They mirror the native `src-tauri/src/native_docs.rs` reference logic
//! (`serialize_document_ink_from_docs` @ :634 and `open_document_from_bytes` @ :522)
//! but pass `scratch = None` to the serializer, because TASK-207 disabled L3
//! scratch paging on wasm32. Keeping them free of `WasmApp`/`EngineHandle` means
//! the round-trip is unit-testable on the desktop target (see `tests` below),
//! where the wasm engine cannot be constructed.
//!
//! This module touches NO core `ink-engine` render/brush logic — it only calls
//! the already-pub `ink_engine::io::{serialize_ink_document, parse_ink_document}`
//! and `DocumentManager` APIs.

use ink_engine::document::DocumentManager;
use serde_json::{json, Value};

/// Serialize an open document to `.ink` v2 ZIP bytes (compression level 1, no
/// scratch backend — wasm32 has L3 scratch paging disabled since TASK-207).
///
/// Mirrors `native_docs::serialize_document_ink_from_docs`, minus the scratch
/// backend. Takes a microsecond CoW `Arc<TileData>` snapshot under the read
/// guard, then compresses lock-free.
pub fn serialize_ink_from_manager(mgr: &DocumentManager, doc_id: &str) -> Result<Vec<u8>, String> {
    let snapshot = {
        let doc = mgr
            .get_document(doc_id)
            .ok_or_else(|| format!("Document not found: {doc_id}"))?;
        doc.clone_cow_snapshot()
    };
    let result = ink_engine::io::serialize_ink_document(&snapshot, 1, None)?;
    Ok(result.bytes)
}

/// Parse `.ink` v2 ZIP bytes and insert + activate the document.
///
/// Mirrors `native_docs::open_document_from_bytes`'s `.ink` arm: `parse_ink_document`
/// → `insert_and_activate` → `enforce_memory_budget`. A `docId` collision is handled
/// cleanly by closing any existing document with that id first (open = replace), so
/// re-opening a document never errors or leaks the previous instance.
///
/// Returns the same JSON shape as native `native_engine_open_file_bytes`
/// (`OpenNativeDocumentResult`): `{ doc, previewDataUrl, sourceFormat, fileSizeBytes }`.
pub fn open_ink_bytes_from_manager(
    mgr: &mut DocumentManager,
    doc_id: &str,
    file_name: &str,
    max_history_steps: usize,
    bytes: &[u8],
) -> Result<Value, String> {
    // Parse outside the manager lock (pure CPU work; rayon decompresses in parallel).
    let doc = ink_engine::io::parse_ink_document(bytes, doc_id, file_name, max_history_steps)?;
    let preview_data_url = doc.preview_data_url.clone();
    let file_size_bytes = bytes.len() as u64;

    // docId collision: close any existing doc with this id first (open = replace).
    if mgr.get_document(doc_id).is_some() {
        mgr.close_document(doc_id);
    }
    let meta = mgr.insert_and_activate(doc);
    let _ = mgr.enforce_memory_budget();

    serde_json::to_value(json!({
        "doc": meta,
        "previewDataUrl": preview_data_url,
        "sourceFormat": "ink",
        "fileSizeBytes": file_size_bytes,
    }))
    .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use ink_engine::document::{CanvasColorMode, CanvasDimensions, LayerType};
    use ink_engine::tiles::RectI32;

    /// Build a small document with a NON-uniform raster rect (avoids SolidColor
    /// auto-compaction so the round-trip proves real tile bytes survive).
    fn make_doc_with_raster(mgr: &mut DocumentManager, doc_id: &str) -> String {
        let dims = CanvasDimensions {
            width: 256,
            height: 256,
            dpi: 300,
        };
        mgr.create_document_with_texture(
            doc_id,
            "RoundTrip",
            dims,
            CanvasColorMode::Color,
            "#FFFFFF",
            0.0,
            None,
        );
        let layer_id = {
            let doc = mgr.get_document(doc_id).expect("doc created");
            doc.layers
                .iter()
                .find(|l| l.meta.layer_type == LayerType::Raster)
                .map(|l| l.meta.id.clone())
                .expect("raster layer")
        };
        // 64x64 non-uniform RGBA8 pattern at (10,10).
        let w = 64u32;
        let h = 64u32;
        let mut rgba = vec![0u8; (w as usize) * (h as usize) * 4];
        for y in 0..h as usize {
            for x in 0..w as usize {
                let off = (y * w as usize + x) * 4;
                rgba[off] = (x as u8).wrapping_mul(3); // R varies with x
                rgba[off + 1] = (y as u8).wrapping_mul(5); // G varies with y
                rgba[off + 2] = ((x + y) as u8).wrapping_mul(7); // B varies
                rgba[off + 3] = 255; // opaque
            }
        }
        let rect = RectI32::new(10, 10, w, h);
        {
            let doc = mgr.get_document_mut(doc_id).expect("doc");
            doc.ingest_dirty_rect(
                &layer_id,
                rect,
                &rgba,
                false,
                false,
                "raster",
                "test-ingest",
                None,
                None,
                None,
            )
            .expect("ingest raster rect");
        }
        layer_id
    }

    #[test]
    fn serialize_then_open_round_trips_layers_and_raster_pixels() {
        let mut mgr = DocumentManager::default();
        let layer_id = make_doc_with_raster(&mut mgr, "doc-rt");
        let original_layer_count = mgr
            .get_document("doc-rt")
            .expect("doc")
            .layers
            .len();

        // 1. Serialize to .ink bytes.
        let bytes = serialize_ink_from_manager(&mgr, "doc-rt").expect("serialize");
        assert!(!bytes.is_empty(), "serialized .ink must be non-empty");
        // ZIP magic 'PK'.
        assert_eq!(&bytes[0..2], b"PK", ".ink output must be a ZIP archive");

        // 2. Open the bytes into a FRESH manager (simulates a new tab/session).
        let mut mgr2 = DocumentManager::default();
        let meta =
            open_ink_bytes_from_manager(&mut mgr2, "doc-rt", "RoundTrip.ink", 50, &bytes)
                .expect("open");
        assert!(meta.get("doc").is_some(), "open must return doc meta");
        assert_eq!(meta.get("sourceFormat").and_then(Value::as_str), Some("ink"));
        assert_eq!(
            meta.get("fileSizeBytes").and_then(Value::as_u64),
            Some(bytes.len() as u64)
        );

        // 3. Layers round-tripped.
        let doc2 = mgr2.get_document("doc-rt").expect("doc reopened");
        assert_eq!(
            doc2.layers.len(),
            original_layer_count,
            "layer count must survive the round-trip"
        );

        // 4. Non-empty raster tile pixels intact (exact RGBA8 equality).
        let rect = RectI32::new(10, 10, 64, 64);
        let readback = doc2
            .layer(&layer_id)
            .expect("layer present")
            .grid
            .read_rgba8_rect(rect, false, None)
            .expect("read raster rect");
        assert_eq!(readback.len(), 64 * 64 * 4);
        // Spot-check a few pixels against the generated pattern.
        for &(px, py) in &[(0usize, 0usize), (32, 32), (63, 63)] {
            let off = (py * 64 + px) * 4;
            assert_eq!(readback[off], (px as u8).wrapping_mul(3), "R at ({px},{py})");
            assert_eq!(readback[off + 1], (py as u8).wrapping_mul(5), "G at ({px},{py})");
            assert_eq!(readback[off + 2], ((px + py) as u8).wrapping_mul(7), "B at ({px},{py})");
            assert_eq!(readback[off + 3], 255, "A at ({px},{py})");
        }
        // Full-buffer equality (the whole rect must match, not just spot pixels).
        let mut expected = vec![0u8; 64 * 64 * 4];
        for y in 0..64usize {
            for x in 0..64usize {
                let off = (y * 64 + x) * 4;
                expected[off] = (x as u8).wrapping_mul(3);
                expected[off + 1] = (y as u8).wrapping_mul(5);
                expected[off + 2] = ((x + y) as u8).wrapping_mul(7);
                expected[off + 3] = 255;
            }
        }
        assert_eq!(readback, expected, "raster pixels must round-trip byte-exact");
    }

    #[test]
    fn open_replaces_colliding_doc_id_cleanly() {
        let mut mgr = DocumentManager::default();
        make_doc_with_raster(&mut mgr, "doc-collide");
        let bytes = serialize_ink_from_manager(&mgr, "doc-collide").expect("serialize");

        // A different document already occupies the same id.
        mgr.create_document_with_texture(
            "doc-collide",
            "Stale",
            CanvasDimensions {
                width: 64,
                height: 64,
                dpi: 72,
            },
            CanvasColorMode::Color,
            "#000000",
            0.0,
            None,
        );

        // Opening the saved bytes must replace the collision without error.
        let mut mgr2 = DocumentManager::default();
        let meta =
            open_ink_bytes_from_manager(&mut mgr2, "doc-collide", "Saved.ink", 50, &bytes)
                .expect("open over collision");
        assert!(meta.get("doc").is_some());
        let reopened = mgr2.get_document("doc-collide").expect("doc");
        assert_eq!(reopened.name, "RoundTrip", "collision must be replaced by the opened doc");
    }

    #[test]
    fn serialize_missing_doc_errors() {
        let mgr = DocumentManager::default();
        let err = serialize_ink_from_manager(&mgr, "nope").unwrap_err();
        assert!(err.contains("Document not found"), "got: {err}");
    }
}