# pi-codex-native (local extension)

Local runtime-only extraction of `pi-codex-native@0.3.13` from `~/.pi/agent/npm/node_modules/pi-codex-native` for direct local editing and hot reload under `~/.pi/agent/extensions/pi-codex-native/`.

- Pi entry point: `./src/extension.ts` only (`@luan.sh/pi-libtui/src/extension.ts` is excluded and removed).
- Runtime assets kept: `assets/persistent-mode.md`, `assets/persistent-mode-astra.md` (read by `src/provider/persistent-mode.ts`), and `node_modules/@luan.sh/pi-libtui/native-revision` (read by `native-binary.ts`).
- Self-contained runtime dependencies live in `./node_modules/` (`@luan.sh/*`, `partial-json`, `proxy-from-env`, `undici`, and transitive runtime deps). Host-aliased packages (`@earendil-works/*`, `typebox`) are intentionally omitted.
