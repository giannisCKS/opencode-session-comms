# Native presence component

This crate is the bundled native ABI 1.4 component for OpenCode Session Comms live
presence. It reports one loaded native client instance and its current session
to the Session Comms server RPC. It registers no commands, slots, routes, fences,
or storage keys, and it has no UI or picker.

The component uses the host's authenticated `Host::fetch`. It never reads
credentials, never calls a separate broker, and never changes the server.

## Wire contract

Each request is `POST /api/rpc/opencode.session-comms/<method>` with a JSON body
`{"input": ...}`. The component validates the `{"output": ...}` envelope and
requires `output.instanceID` to equal the instance ID it sent.

| Method | Input | Output |
| --- | --- | --- |
| `register` | `instanceID`, optional `sessionID` | `instanceID`, `sessionID` |
| `heartbeat` | `instanceID`, optional `sessionID` | `instanceID`, `sessionID` |
| `unregister` | `instanceID` | `instanceID`, `sessionID` |

`sessionID` is a string or `null`. An omitted session clears the claimed
session. The server owns the 45-second lease, validates that the session
exists, and accepts heartbeat as an admission after a server reload. The
server registry capacity is 256 entries.

The generated instance ID has the form
`session-comms-native-<pid>-<12 hex>-<8 hex>`. It is unique per loaded instance,
bounded below 64 bytes, and printable non-space ASCII.

The component observes `Read::route` every 100 ms. A `Session` route reports
its ID; `Home` and plugin routes report no session. A changed route sends
`register` immediately, without waiting for the heartbeat. A heartbeat is due
every 15 seconds. A request has one in-flight limit and a 5-second logical
timeout. A failed or timed-out operation retries after 1 second, doubling to
a 10-second cap. A late reply after a timeout is ignored by request ID.

Disposal stops the timer and sends one best-effort `unregister` when a
registration exists. The host may drop that reply after disposal starts.
A delayed heartbeat can arrive after unregister and restore presence until its 45-second lease expires.

## Build

Build and test from this directory. On a fresh checkout, run `cargo fetch --locked` first to populate the dependency cache.

```sh
cd /path/to/opencode-session-comms/native
cargo test --offline
cargo fmt --check
cargo clippy --offline --all-targets -- -D warnings
cargo build --release --offline
```

Validated on 2026-11-26 with rustc 1.95.0 and cargo 1.95.0:

| Command | Exit status |
| --- | --- |
| `cargo test --offline` | 0; 14 passed, 0 failed |
| `cargo fmt --check` | 0 |
| `cargo clippy --offline --all-targets -- -D warnings` | 0 |
| `cargo build --release --offline` | 0 |

The release artifact is:

```text
native/target/release/libopencode_session_comms_presence.so
```

Build the shared object locally; it is not distributed with the source repository or npm package.

The build needs the local offline cargo cache for the vendored ABI's
transitive registry crates (`serde`, `serde_json`, `bytes`, `indexmap`, `url`,
and their dependencies). The ABI source is vendored in this directory, but
those registry crates are not. This build made no network request.

## Activation

The native preview client loads this library; the TypeScript TUI client does
not. Copy the release artifact into `native/lib/` before activation to preserve it across `cargo clean`.
Activate it by adding the absolute installed path to the existing
`plugins` array in `~/.config/opencode/cli.json`:

```json
{
  "plugins": [
    "<checkout>/native/lib/libopencode_session_comms_presence.so"
  ]
}
```

Keep every existing plugin entry. Make a backup before editing the shared
configuration. Reload or launch the native client after the change.

The artifact is ready for manual activation. This repository does not inspect
or change global OpenCode configuration; verify your current configuration
before editing it. Any existing backup or snapshot of prior configuration is
historical evidence unless independently re-verified. Live loading still
requires verification after a manual client reload.

## Rollback

1. Remove only the `libopencode_session_comms_presence.so` entry from
   `~/.config/opencode/cli.json`. Restore the saved configuration if needed.
2. Reload or restart the native client.
3. Keep the source and backup for rollback. Do not remove other Session Comms files.

The component keeps no on-disk state. Server leases expire 45 seconds after
the last heartbeat, and disposal attempts an unregister.

## Vendored ABI

`vendor/` contains the `anomalyco/opencode` ABI 1.4 sources from commit
`18d93ef5ca5252a6fe3816eee680de9351be9efb`. The MIT license is preserved as
`vendor/LICENSE`.

SHA-256 of the copied files:

```text
625f0f619133f89bbbb2abe37369613dfa1885eba1e50d02170deb62bb42cb6b  vendor/LICENSE
5b7ce87ebfe6fc6426eb512ac0b91c108f32b20253ace562b7f444e4b8b582d4  vendor/opencode-plugin-abi/Cargo.toml
db02dd22d4cbdb6b02f3d67724305db04c1035a321a1f7d775e8069b84533108  vendor/opencode-plugin-abi/src/lib.rs
7c91b9e228c054a0141bfd63e68d0a7eb4a4cd3ddab05271d4590368bd816f5d  vendor/opencode-api-types/Cargo.toml
2968fecf7934dba050935ec8105e36de40629aea017f7097234833374108a913  vendor/opencode-api-types/src/de.rs
c50af8cccbc44aef6f85dc83177f33afc9bd757f8db01e8eabb6c99728ac86e3  vendor/opencode-api-types/src/js.rs
c4a87afcd00f57852f432f4373d73b8f8fbe978167e6be2408a36153e53ad1c6  vendor/opencode-api-types/src/lib.rs
2c405869dc53511f495a0b61501dbb8f11eb24d6834850168bac7dc79e043bec  vendor/opencode-api-types/src/ser.rs
9140a3fda759998b7c2922423c71baf19375616e43d43e10741950b29248786c  vendor/opencode-api-types/src/types.rs
```

## Tests

The `#[cfg(test)]` modules use a fake host. They cover the register envelope,
session and Home route changes, heartbeat timing, one in-flight request,
timeout retry with a late-reply rejection, a reply for another request,
bounded failure retry, invalid output rejection, plugin-route clearing,
disposal unregister, instance ID bounds, and timer stop.

## Limits

- A host without `Setup::waker` has no periodic polling or heartbeat.
- The 100 ms route poll is not an event subscription; a route change is
  observed on the next tick.
- Presence is advisory and process-local. It is not client authentication.
- `unregister` on disposal is best effort because the host can drop replies
  after disposal starts.
- The library is Linux x86-64 and requires a native client with ABI 1.4.
- No live client load, server RPC, lease expiry, or capacity behavior was
  checked in this lane. Those checks need the installed client and server.
