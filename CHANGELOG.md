# Changelog

All notable changes to SoundBridge. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

## [0.3.1] - 2026-12-31

### Fixed
- Ubuntu: *Quit SoundBridge* now shows in the dock icon's right-click menu.

## [0.3.0] - 2026-12-31

### Added
- **Runs in the background.** Closing the window keeps SoundBridge connected, with an icon
  in the tray (Windows: next to the clock; Ubuntu: top right). The icon's menu shows what is
  connected, opens the window and quits.
- Quit from the window, the tray icon, or a right-click on the dock / taskbar icon.

## [0.2.0] - 2026-12-31

### Added
- **Nearby devices.** PCs on the same network with SoundBridge open find each other.
  *Send my sound* sends a request; the other PC picks *Always allow*, *Allow once* or
  *Decline*. No address, no password. Both screens show the same 6-digit code.
- Devices that were always allowed reconnect by themselves after a restart, a sleep or a
  new IP address. They are recognised by a private key, not by name or address.
- A switch to hide this PC from others on the network.
- **Linux support** (tested on Ubuntu 26.04 with PipeWire): system-audio capture without
  the screen-share picker, and a `.deb` package (`npm run dist:linux`).
- `scripts/test-nearby.js`, run by `npm test`.

### Changed
- New interface: devices first, an approval pop-up, and technical options folded away.
- Opening SoundBridge a second time brings the existing window forward.

## [0.1.1] - 2026-09-16

### Added
- Windows installer (`SoundBridge-Setup-<version>.exe`, NSIS via electron-builder):
  per-user install with no admin prompt, Start Menu and desktop shortcuts, uninstaller
  entry in *Apps & features*, optional install folder.
- An app icon (`assets/icon.svg`), rendered by Electron itself (`npm run icon`), used by
  the window, the installer and the shortcuts.
- `release` workflow: pushing a `v*` tag builds the installer and the portable zip on a
  GitHub runner, writes `SHA256SUMS.txt`, and publishes the release with the matching
  CHANGELOG section as notes.
- The `build` workflow now also produces the installer as an artifact.

### Changed
- The portable zip now includes `LICENSE` and the icon.

## [0.1.0] - 2026-09-16

First release.

### Added
- Host / Join modes with a password-protected WebSocket signaling channel
  (PBKDF2 + AES-256-GCM, mutual authentication, replay protection).
- System-audio capture on Windows (WASAPI loopback via Chromium), with an option to mute
  the sender's own speakers while sharing.
- Microphone sharing from any input device.
- WebRTC transport: Opus stereo, selectable quality 64 to 510 kb/s, 10 ms packets,
  in-band FEC, DTLS-SRTP, STUN, automatic ICE restart.
- Playback to any output device with volume and mute; per-stream labels
  (system audio / microphone).
- Live per-peer stats: bitrate, RTT, jitter-buffer delay, link path.
- Profiles that remember role, address, password, devices and quality;
  "Start automatically when SoundBridge opens".
- Automatic reconnection on the joiner with backoff.
- Portable packaging (`npm run pack`) that keeps the stock signed `electron.exe`.
- Signaling test suite and a one-machine end-to-end test with screenshots.

[Unreleased]: https://github.com/aakashchamola/soundbridge/compare/v0.2.0...HEAD
[0.2.0]: https://github.com/aakashchamola/soundbridge/compare/v0.1.1...v0.2.0
[0.1.1]: https://github.com/aakashchamola/soundbridge/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/aakashchamola/soundbridge/releases/tag/v0.1.0
