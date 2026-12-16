//! System memory probes used to keep optional allocations from pushing small machines into
//! paging or out-of-memory device loss.

/// Returns `true` when at least `bytes` of physical RAM are currently available.
///
/// Fails open: if the OS query fails, callers proceed as before.
#[cfg(target_os = "windows")]
pub fn has_available_physical_memory(bytes: u64) -> bool {
    use windows_sys::Win32::System::SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX};
    let mut status: MEMORYSTATUSEX = unsafe { std::mem::zeroed() };
    status.dwLength = std::mem::size_of::<MEMORYSTATUSEX>() as u32;
    let ok = unsafe { GlobalMemoryStatusEx(&mut status) };
    if ok == 0 {
        return true;
    }
    status.ullAvailPhys >= bytes
}

/// Linux: `MemAvailable` from `/proc/meminfo` (the kernel's estimate of RAM usable without
/// swapping, page cache included).
#[cfg(target_os = "linux")]
pub fn has_available_physical_memory(bytes: u64) -> bool {
    match std::fs::read_to_string("/proc/meminfo")
        .ok()
        .and_then(|text| parse_mem_available_bytes(&text))
    {
        Some(available) => available >= bytes,
        None => true,
    }
}

/// WASM: no OS RAM query exists. Assume a conservative fixed budget (256 MB) so the engine
/// never over-allocates tile pools in a browser tab (Safari Jetsam kills at ~1.5 GB total).
#[cfg(target_arch = "wasm32")]
pub fn has_available_physical_memory(bytes: u64) -> bool {
    const WASM_ASSUMED_AVAILABLE_BYTES: u64 = 256 * 1024 * 1024;
    bytes <= WASM_ASSUMED_AVAILABLE_BYTES
}

#[cfg(not(any(target_os = "windows", target_os = "linux", target_arch = "wasm32")))]
pub fn has_available_physical_memory(_bytes: u64) -> bool {
    true
}

/// Parses the `MemAvailable:   123456 kB` line of `/proc/meminfo` into bytes.
#[cfg(any(target_os = "linux", test))]
fn parse_mem_available_bytes(meminfo: &str) -> Option<u64> {
    let line = meminfo.lines().find(|l| l.starts_with("MemAvailable:"))?;
    let mut parts = line["MemAvailable:".len()..].split_whitespace();
    let value: u64 = parts.next()?.parse().ok()?;
    let multiplier = match parts.next() {
        Some("kB") | None => 1024,
        Some(_) => return None,
    };
    value.checked_mul(multiplier)
}

#[cfg(test)]
mod tests {
    #[test]
    fn tiny_request_is_always_available() {
        assert!(super::has_available_physical_memory(1));
    }

    #[test]
    fn absurd_request_is_never_available() {
        let probed = cfg!(any(target_os = "windows", target_os = "linux"));
        assert!(!super::has_available_physical_memory(u64::MAX) || !probed);
    }

    #[test]
    fn parses_mem_available_line() {
        let meminfo = "MemTotal:       16314588 kB\nMemFree:         1203764 kB\nMemAvailable:    9876543 kB\nBuffers:          123 kB\n";
        assert_eq!(super::parse_mem_available_bytes(meminfo), Some(9_876_543 * 1024));
        assert_eq!(super::parse_mem_available_bytes("MemTotal: 1 kB\n"), None);
        assert_eq!(super::parse_mem_available_bytes("MemAvailable: x kB\n"), None);
    }
}
