# pi-codex-native (local extension)

This local copy of `pi-codex-native@0.3.13` loads from `~/.pi/agent/extensions/pi-codex-native/`. Pi loads `src/extension.ts`; `@luan.sh/pi-libtui` is a library dependency, not a second extension entry point.

## Install dependencies

A clean checkout does not include `node_modules`. Run `npm install --omit=dev --legacy-peer-deps` from this extension directory to install the runtime dependencies listed in `package.json`. Pi supplies the `@earendil-works/*` and `typebox` peers.

Keep `assets/persistent-mode.md` and `assets/persistent-mode-astra.md` with the extension. The `@luan.sh/pi-libtui` package supplies the `native-revision` file used to locate or build the native tool.

## Audio and reasoning

Paste a path and ask a question, e.g. `How many voices are in ./meeting.wav?`. On supported Codex models the agent can choose `read_audio` for native listening or an available transcription tool. Mentioning a path alone does not trigger an automatic upload.

With `openai-codex/gpt-6.3-astra` selected, run `/audio "recording.wav" How many speakers are there?` in an idle interactive session. WAV, MP3, M4A, WebM and Ogg recordings go directly to Codex. The extension holds up to 50 MiB of audio in memory per session. Reattach after reload or resume; the saved prompt contains the filename and question, not the recording.

`/codex reasoningMode ultra` selects the model's multi-agent effort (`xhigh` on GPT-6.3 Astra) and encourages delegation when Pi exposes `subagent`. Use `/codex reasoningMode persistent` for long-running work or `/codex reasoningMode pi` to restore Pi's thinking level. These settings apply to the session, independently of speed.

In persistent mode the Pi 1.12 and `pi-cc-extensions` footers show `persistent` instead of the normal effort. `/thinking` still changes the level you return to. Switching providers or resetting the mode restores the original footer. If the host layout does not expose a compatible footer slot, the extension publishes a separate `codex-native-reasoning` status.

## Switch Codex speed

Run `/fast` for Fast (`priority`) or `/ultrafast` for Ultra Fast (`ultrafast`). Repeat the same command to return to standard speed, or run the other command to switch tiers. `/fast status` shows the selection. `/fast off` clears either tier.

The `/codex fast` and `/codex ultrafast` commands use the same branch-specific selection. Changes apply to the next request. The footer shows the requested tier. Availability and charges depend on the model and account.

## Codex allowance

In an interactive Codex subscription session, `Codex 5h 75% · 7d 40% left` shows **remaining** allowance, not usage. The footer refreshes every minute and after a turn if at least 15 seconds have elapsed. `/codex usage` opens the full view including reset information. If the status does not fit, use `/ccstyle` to move `codex-usage` to a separate footer line.

The background check uses only the official usage endpoint. It does not request reset credits or use Reserve. It clears the status when data is unavailable or you switch providers. Spark models require a matching allowance. Disable `@calesennett/pi-codex-usage` to avoid duplicate polling and writes to the same status key.

## `web__run` on Windows

`web__run` needs a standalone `web-run.exe`, which the JavaScript dependencies do not include. To use an existing build, set `PI_CODEX_WEB_RUN_BIN` to its full path before starting Pi. Cargo is not needed to run that executable.

Without an override, Pi looks for a managed build first, then a build in the development checkout, if present. If the checkout exists but has no build, run `cargo build --release -p web-run` there. If neither a managed build nor a checkout exists, the first call uses `cargo` on `PATH` to install `web-run` at the revision in `native-revision`.

## Cache diagnostic log permissions

On Windows, new diagnostic logs inherit access permissions from their containing directory, `<agent-dir>/logs/codex-native/`. The extension's `0700` directory and `0600` file modes do not restrict the Windows access control list (ACL). Verify the directory's ACL before enabling file logging on a shared machine.

## Run the tests

From this extension directory, run `node --test "tests/*.test.mjs"`. The tests default to Pi's Bun global installation under your home directory. To test another installation, set `PI_TEST_HOST_ROOT` to its `node_modules` directory, or set `PI_ROOT` to the `@earendil-works/pi-coding-agent` package directory. `PI_ROOT` takes precedence. The test host must also provide the sibling `pi-ai` and `pi-tui` packages.
