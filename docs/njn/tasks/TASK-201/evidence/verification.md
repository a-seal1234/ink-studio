# TASK-201 verification — barrel roll → brush twist (wiring + regression)

Device: Xiaomi Pad 8 (`yupei`, 3200×2136), Wi-Fi ADB. Build: debug APK from
`inkstudio-spike` (upstream `fb04150` + TASK-194..201 diffs, uncommitted on
`main`). Reference (read-only): Krita fork `PenEngineClient.java` /
`KisAndroidPenBridge.cpp` / `KisStylusRotationProvider.cpp` + main-repo docs
`PEN-SETTINGS.md` / `KRITA-PEN-INTEGRATION.md` / `XIAOMI-SERVICE-REVERSE.md`.
`krita/` untouched; upstream repo untouched.

## What shipped (one file: `src-tauri/src/android_host/mod.rs`)

1. **Sign/range mapping (from the shipped Krita implementation):** the vendor
   stream reports `axis17 * 360` in **−180..180** degrees (rounded int in
   Kotlin). Krita stores exactly that range (`KisStylusRotationProvider`
   normalises to −180..180, dab angle = `180 − rotation` one-to-one opposite).
   Ink Engine's twist convention is degrees consumed through
   `rem_euclid(360)` in the doc-space transform and circular-Ema smoothed by
   the stabilizer, so the Android host stores the raw decoded degrees and
   wraps with `rem_euclid(360)` at stamp time — same physical angle, engine
   range. No sign flip: the engine's Twist mode is defined as
   `dab = twist + base_angle` in screen space then doc-transformed
   (camera rotation/flip handled inside the engine), which is the direct
   equivalent of Krita's identity-sensor path. Flip point, if a user ever
   wants the opposite direction, is the Brush Studio base-angle/semantics —
   not the host.
2. **Store:** `LAST_ROTATION_DEG: Mutex<Option<i32>>` replaces the TASK-200
   `AtomicBool` placeholder. `stylus_rotation(degrees)` stores the raw value
   and still emits the React Tauri event unchanged.
3. **Stamp:** `pointer()` now sets
   `twist: current_sample_twist().unwrap_or(0.0)` — the latest wrapped roll
   once the posture stream has reported, `0.0` before that (byte-identical
   behaviour to before TASK-201 until the first posture event).

## Evidence on Pad

- `cargo check --target aarch64-linux-android --lib`: pass (after fixing a
  parking_lot `Mutex` API slip: guard vs `Result`).
- Debug APK build + `adb install -r`: pass.
- Cold launch: `InkPenEngine: bind requested bound=true` →
  `registered=true` → `feature(1,1)/(2,1) requested`; window draws normally
  (Restore dialog over Welcome, `01-launch.png`); pid alive.
- Regression spot-check: injected keys 195/196 still reach Kotlin+Rust with
  paired logs (`pen gesture#1 key=195`, `Android pen gesture key=196 action=0
  repeat=0`); screenshot `02-gesture-spotcheck.png`.

## Limits / owed (explicit)

- **Physical barrel-roll glass pass is owed.** ADB cannot inject the vendor
  posture stream (`onGenericMotionEvent` source `0x01000010`, axis 17), so
  end-to-end proof that rolling a Twist-mode chisel/flat brush rotates its
  dab still needs the real Focus Pen Pro in hand. The value path
  (Kotlin decode → JNI → Rust store → `sample.twist` → engine stabilizer/
  dynamics) is fully wired and compile/install/launch verified.
- Direction sanity is by-convention against the shipped Krita product
  (same decoded degrees, engine consumes `twist + base`); if the glass pass
  shows mirrored rotation, the one-line flip is
  `(-deg).rem_euclid(360)` in `current_sample_twist` — do not change the
  Kotlin decode.

## LAN-host + socket question (research note, no code changed)

Current stack (verified in-repo): host = in-app `WebRtcHostHub`
(star topology, host is the hub), guests = `WebRtcGuestClient`; all stroke
traffic rides **RTCDataChannels** (ordered reliable + unordered ephemeral);
signaling = public MQTT-over-WSS relays (`broker.emqx.io`, HiveMQ,
mosquitto) **or a custom signaling URL** (`customSignalingUrl`, already
wired through host hub, guest client and `?sig=` URL param); ICE = public
STUN by default with optional TURN config.

Assessment of "Android host serves the web client file on the LAN, guests
load it and connect straight to a socket":

- **Serving the page from the Pad is the weak link**, for three independent
  reasons: (1) browsers only expose WebRTC/getUserMedia-class APIs in
  secure contexts — `http://192.168.x.x` pages get no `RTCPeerConnection`
  media/datachannel in several engines and hard failures in others, so the
  guest page would need HTTPS (self-signed certs guests must trust =
   friction) or a public HTTPS origin; (2) Android background-kills /
  Doze the process when the host app leaves the foreground or the screen
  sleeps — a LAN host that dies when the tablet locks is not a host;
  (3) the Pad's IP changes (DHCP), guests off-LAN can't reach it at all.
- **Raw TCP socket instead of WebRTC does not help guests:** browsers have
  no raw-TCP API — a "socket" from a web page means WebSocket, which still
  needs a WebSocket server process somewhere reachable. Inside the LAN
  that server would also have to live on the Pad (same kill/IP problems)
  unless a tiny always-on relay exists. And a plain-TCP/WebSocket guest
  path would fork the protocol: the hub, roles, history replay and collab
  sync all ride the current channel framing + chunking, so a second
  transport is a second implementation to maintain/test.
- **Recommended shape (zero new transport):** keep WebRTC star + in-app
  hub; serve the **guest page from public HTTPS** (the app already builds
  for web via Vite; GitHub Pages landing exists), and point its signaling
  at either the existing public MQTT relays (works today, no server to run)
  or a small self-hosted relay (`?sig=` already supported) when privacy/
  offline-LAN is required. For a **pure-LAN, no-internet** session the
  signaling relay still needs a home — a 20-line WebSocket relay on any
  always-on LAN box (mini-PC, router, old laptop) beats hosting anything
  on the Pad. TURN only matters off-LAN/behind strict NAT; inside one LAN,
  host candidates connect directly.
