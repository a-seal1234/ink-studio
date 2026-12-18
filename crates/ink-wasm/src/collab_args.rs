//! TASK-208 web collab parity (NET-1): pure parsing helpers shared by the
//! wasm32 dispatch arms in `commands.rs`.
//!
//! These live outside the wasm-only bindings so the exact JSON / binary
//! contracts the TypeScript bridge sends can be unit-tested on the host target
//! (the wasm `EngineHandle` cannot be constructed there).

use ink_engine::collab::{RemoteStrokePoint, RemoteStrokeStartParams};
use serde_json::Value;

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

/// Percent-decode an IPC header value. The bridge encodes ids and JSON with
/// `encodeURIComponent` (same convention as the native raw-body headers).
pub fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(hi), Some(lo)) = (hex_val(bytes[i + 1]), hex_val(bytes[i + 2])) {
                out.push((hi << 4) | lo);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// `x-dispose-strokes`: percent-encoded JSON `[[peerId, strokeId], ...]`.
pub fn parse_dispose_strokes(header: Option<&str>) -> Vec<(String, String)> {
    header
        .and_then(|s| serde_json::from_str::<Vec<(String, String)>>(&percent_decode(s)).ok())
        .unwrap_or_default()
}

/// Tile-delta batch body:
/// `[count u32 LE] ([layer_id_len u16 LE][layer_id utf8][pkt_len u32 LE][pkt])*`.
pub fn parse_tile_delta_batch(body: &[u8]) -> Result<Vec<(String, Vec<u8>)>, String> {
    if body.len() < 4 {
        return Ok(Vec::new());
    }
    let count = u32::from_le_bytes([body[0], body[1], body[2], body[3]]) as usize;
    let mut out = Vec::with_capacity(count.min(4096));
    let mut off = 4usize;
    for _ in 0..count {
        if off + 2 > body.len() {
            return Err("Truncated tile batch (layer id length)".to_string());
        }
        let id_len = u16::from_le_bytes([body[off], body[off + 1]]) as usize;
        off += 2;
        if id_len == 0 || off + id_len > body.len() {
            return Err("Truncated tile batch (layer id)".to_string());
        }
        let layer_id = std::str::from_utf8(&body[off..off + id_len])
            .map_err(|_| "Tile batch layer id is not UTF-8".to_string())?
            .to_string();
        off += id_len;
        if off + 4 > body.len() {
            return Err("Truncated tile batch (packet length)".to_string());
        }
        let pkt_len =
            u32::from_le_bytes([body[off], body[off + 1], body[off + 2], body[off + 3]]) as usize;
        off += 4;
        if off + pkt_len > body.len() {
            return Err("Truncated tile batch (packet)".to_string());
        }
        out.push((layer_id, body[off..off + pkt_len].to_vec()));
        off += pkt_len;
    }
    Ok(out)
}

/// `native_collab_remote_stroke_start` args: `{ params: RemoteStrokeStartParams }`.
pub fn remote_stroke_start_params(args: &Value) -> Result<RemoteStrokeStartParams, String> {
    let params = args.get("params").ok_or("params required")?;
    serde_json::from_value(params.clone()).map_err(|e| format!("params: {e}"))
}

/// `native_collab_remote_stroke_chunk` args: `{ points: RemoteStrokePoint[] }`.
pub fn remote_stroke_points(args: &Value) -> Result<Vec<RemoteStrokePoint>, String> {
    let points = args.get("points").ok_or("points required")?;
    serde_json::from_value(points.clone()).map_err(|e| format!("points: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn percent_decode_round_trips_encoded_ids_and_json() {
        assert_eq!(percent_decode("layer-a%2Fb%20c"), "layer-a/b c");
        // encodeURIComponent('[[\"p1\",\"s 1\"]]')
        let raw = r#"[["p1","s 1"]]"#;
        let encoded: String = raw
            .bytes()
            .map(|b| match b {
                b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'!' | b'~' | b'*'
                | b'\'' | b'(' | b')' => (b as char).to_string(),
                _ => format!("%{b:02X}"),
            })
            .collect();
        assert_eq!(percent_decode(&encoded), raw);
    }

    #[test]
    fn parse_dispose_strokes_reads_percent_encoded_json_pairs() {
        let header = "%5B%5B%22peer-a%22%2C%22stroke-1%22%5D%5D";
        assert_eq!(
            parse_dispose_strokes(Some(header)),
            vec![("peer-a".to_string(), "stroke-1".to_string())]
        );
        assert!(parse_dispose_strokes(None).is_empty());
        assert!(parse_dispose_strokes(Some("not-json")).is_empty());
    }

    #[test]
    fn parse_tile_delta_batch_reads_the_bridge_layout() {
        // [count=2] [id_len=3]["abc"] [pkt_len=2][9,8] [id_len=2]["de"] [pkt_len=1][7]
        let body: Vec<u8> = vec![
            2, 0, 0, 0, 3, 0, b'a', b'b', b'c', 2, 0, 0, 0, 9, 8, 2, 0, b'd', b'e', 1, 0, 0, 0, 7,
        ];
        let entries = parse_tile_delta_batch(&body).expect("valid batch");
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0], ("abc".to_string(), vec![9, 8]));
        assert_eq!(entries[1], ("de".to_string(), vec![7]));
    }

    #[test]
    fn parse_tile_delta_batch_rejects_truncation_and_empty_ids() {
        assert!(parse_tile_delta_batch(&[1, 0, 0]).is_ok()); // < 4 bytes: empty
        assert!(parse_tile_delta_batch(&[1, 0, 0, 0]).is_err()); // missing id length
        assert!(parse_tile_delta_batch(&[1, 0, 0, 0, 0, 0]).is_err()); // zero-length id
        assert!(parse_tile_delta_batch(&[1, 0, 0, 0, 2, 0, b'a']).is_err()); // truncated id
        assert!(parse_tile_delta_batch(&[1, 0, 0, 0, 1, 0, b'a', 4, 0]).is_err()); // truncated pkt
    }

    #[test]
    fn remote_stroke_start_matches_the_typescript_bridge_payload() {
        // Exactly the shape nativeCollabRemoteStrokeStart({ params }) sends.
        let args = json!({
            "params": {
                "peerId": "peer-a",
                "strokeId": "stroke-1",
                "layerId": "layer-a-1",
                "color": "#ff2244",
                "size": 40.0,
                "opacity": 0.8,
                "hardness": 0.9,
                "isEraser": false,
                "usePressureSize": true,
                "flow": 0.6,
                "spacing": 0.1,
                "roundness": 1.0,
                "angleDeg": 0.0,
                "usePressureOpacity": false,
                "minSizeFactor": 0.1,
                "tipHash": null,
                "symmetry": null
            }
        });
        let params = remote_stroke_start_params(&args).expect("bridge payload parses");
        assert_eq!(params.peer_id, "peer-a");
        assert_eq!(params.stroke_id, "stroke-1");
        assert_eq!(params.layer_id, "layer-a-1");
        assert_eq!(params.size, 40.0);
        assert!(remote_stroke_start_params(&json!({})).is_err());
    }

    #[test]
    fn remote_stroke_points_match_the_typescript_bridge_payload() {
        // Exactly the shape nativeCollabRemoteStrokeChunk({ points }) sends.
        let args = json!({
            "peerId": "peer-a",
            "strokeId": "stroke-1",
            "points": [
                { "x": 12.5, "y": 30.0, "pressure": 0.7, "width": 8.0, "tiltX": 1.0, "tiltY": 2.0, "twist": 3.0, "isCorner": true },
                { "x": 13.0, "y": 31.0, "pressure": 0.6 }
            ]
        });
        let points = remote_stroke_points(&args).expect("bridge payload parses");
        assert_eq!(points.len(), 2);
        assert_eq!(points[0].x, 12.5);
        assert_eq!(points[0].width, 8.0);
        assert_eq!(points[0].twist, 3.0);
        assert!(points[0].is_corner);
        assert_eq!(points[1].pressure, 0.6);
        assert!(remote_stroke_points(&json!({ "points": "nope" })).is_err());
    }
}
