# C-LAN

C-LAN is a lightweight Tauri 2 app for private local-network group chat and file sharing. The app targets macOS, Windows, and Android.

## Features

- Device profile and stable, randomly generated local device ID (not a motherboard or BIOS identifier).
- Personal notes and groups, persisted in the app data folder.
- Personal clipboard that captures copied text and images on the device into a saved list ("My clipboard").
- UDP LAN discovery, invite-code joining with compact copyable codes and scannable invite QR codes, and nearby-group join requests that can be shown as a QR code for host approval.
- Group messages and file/folder sharing over direct TCP connections, encrypted with ChaCha20-Poly1305 using the invite code.
- Approved nearby joins exchange group access over an ephemeral X25519 + ChaCha20-Poly1305 channel.
- Messages and file offers are retained locally and synchronized when group members reconnect. A group member holding a local copy of a shared file must be online to transfer it.
- Groups created with owner metadata can be deleted by their creator. A signed LAN notice removes the group from online members; supported offline devices can receive the retained notice when they reconnect to a device carrying it. This also removes the group's C-LAN history and cached files, but not files already exported elsewhere. Older groups without creator metadata can be claimed on this device from Group settings to enable deletion.
- Received files are checked against their SHA-256 digest and can be saved to a user-selected location.
- Minimal dark and light themes.

C-LAN has no cloud service or relay. Devices need to be on a LAN that permits UDP broadcast and connections to TCP port 45873; network isolation or firewall rules may prevent discovery or transfers. Invite codes are 128-bit random values. A hash of the code is advertised for nearby-group discovery, but the code itself is not sent in discovery beacons. Profiles, messages, group codes, and transfer metadata are stored locally in the app data folder; local data is not encrypted at rest.

## Platform status

GitHub Actions builds an unsigned arm64 release APK, an Apple Silicon macOS DMG, and x64 Windows installers on pushes to `main`; each workflow can also be started manually. The APK is not installable until it is signed. A successful build replaces older artifacts for that platform, while workflow run history remains available. Failed builds leave the last successful artifact in place. Download the current packages from the latest successful workflow run. Desktop installers are not code-signed, so macOS or Windows may show an unsigned-app warning. Android support still needs device testing, including camera access, local-network permissions, and file-picker behavior.

## Development

Requirements:

- Node.js 20.19+ or 22.12+
- Rust stable with Cargo
- macOS: Xcode Command Line Tools
- Android builds: Android Studio, Android SDK, and a configured Android NDK/JDK

For this Mac development environment, expose the temporary toolchain from the project root:

```sh
export RUSTUP_HOME="$PWD/../.lan-share-rust/rustup"
export CARGO_HOME="$PWD/../.lan-share-rust/cargo"
export PATH="$RUSTUP_HOME/toolchains/stable-aarch64-apple-darwin/bin:/opt/homebrew/opt/rustup/bin:$PATH"
```

Install dependencies and run the desktop app:

```sh
npm install
npm run tauri dev
```

Build the web UI:

```sh
npm run build
```

Initialize Android support and build an arm64 debug APK locally (requires Android SDK, NDK, and JDK 17):

```sh
npm run tauri -- android init --ci
npm run tauri -- android build --apk --debug --target aarch64 --ci
```

The generated Android manifest includes `INTERNET`, `ACCESS_NETWORK_STATE`, `ACCESS_WIFI_STATE`, and `CHANGE_WIFI_MULTICAST_STATE` for LAN discovery and transfers, plus `CAMERA` for QR scanning. macOS bundles include local-network and camera usage descriptions in `src-tauri/Info.plist`.

## Temporary Rust setup

For this development session, Rust is installed under `../.lan-share-rust` and rustup is installed with Homebrew. Once development is finished, remove only these C-LAN toolchain components:

```sh
brew uninstall rustup
rm -rf ../.lan-share-rust
```

Do not run the cleanup commands until all native builds are complete.
