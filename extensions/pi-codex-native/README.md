# pi-codex-native (local extension)

This local fork of `pi-codex-native@0.3.13` runs inside Pi 1.12 or later. It supplies the `openai-codex` provider, SSE and WebSocket transport, native compaction, and Codex controls. It does not require the Codex CLI. Pi loads `src/extension.ts` from `~/.pi/agent/extensions/pi-codex-native/`.

## Quick start

Run `/reload`, select `openai-codex/gpt-6.3-astra`, then use `/status` to check the active model, reasoning, speed, context window, tools and cached allowance. `/status` makes no network request. Use `/usage` to fetch account limits and reset information.

| Command | Action |
| --- | --- |
| `/diff` | Browse staged, unstaged and untracked Git changes from the worktree root. Nothing is sent to the model. |
| `/persistent` | Toggle the reasoning override on this branch. `off` restores the previous Pi or Ultra selection. `status` checks the override without changing it. |
| `/codex context large` | Use a 600k local window for this session. Other presets: `smart` 180k, `balanced` 272k, `enhanced` 400k and `max` 1M. A preset cannot raise a server-side limit. |
| `/codex` | Open settings. `/codex get` prints the values, and `/codex help` lists commands. |

`/codex diff`, `/codex status`, `/codex usage` and `/codex persistent` provide the same controls if another extension owns a short command.

In `/diff`, use the arrow keys to scroll and pan, Page Up/Down to jump, Home/End to reach the ends, and Esc or `q` to close. The viewer runs local Git with external diff helpers, text conversion, executable clean filters and network fetches disabled. It limits output to 512 KiB per Git command, 64 untracked files and about 16,000 rows. It marks skipped or truncated data. Ignored files and nested untracked repositories are excluded.

## Working through a long task

After native Codex compaction, Pi saves the system instructions and leading developer and context messages in the session file alongside the checkpoint. `pi --resume`, `pi -c`, `/reload` and subsequent native compactions reuse that prompt on the active branch. Edits to `AGENTS.md` or the system prompt take effect in a new session (`/new`). Available tools, reasoning settings and new messages remain live.

The lock follows the latest compaction on the branch. Returning to a point before it or replacing it with a local summary stops using that checkpoint. For older checkpoints, the extension can recover the text of Pi's saved system message if present, but cannot reconstruct an unsaved provider prompt.

`/persistent on` applies to the next model request. It does not start a background service or keep Pi running after the turn ends. The model can check UTC time with `clock.curr_time` or wait with `clock.sleep` (1 ms to 12 hours). New queued input interrupts the wait without consuming the message. Pi cancellation aborts the tool. `/codex sleepTool off` removes it. Automatic time reminders are separate: `/codex currentTimeReminder off` disables them.

In the main interactive terminal, `send_message_to_user_async` displays a message without pausing the turn. GPT-6.3 Astra, GPT-6.2 Astra and GPT-6.2 Sol also have `request_user_input_async`. Reply in Pi's editor. Suggested answers are displayed as text, not a modal selector. Delivery does not imply approval. `/codex sendMessageToUserAsync off` disables both tools. They are not offered to headless sessions.

The [Codex reference revision](https://github.com/openai/codex/tree/966b4b198f0ab6743ef3b98460abec5cd198d910/codex-rs) defines the clock and async tool contracts in `core/src/tools/handlers`, model capabilities in `models-manager/models.json`, and the Git comparisons in `tui/src/get_git_diff.rs`. Pi supplies the editor, tool permissions, task list and subagents. The separate [hashline patch extension](../hashline-apply-patch/README.md) supplies `apply_patch`.

## Pi and optional CC integration

`/codex` uses Pi's searchable settings list. `/usage` uses Pi's selection and confirmation dialogs. Pi or `pi-cc-extensions` renders `web__run` and `change_reasoning`. The extension does not replace the editor or footer, register global shortcuts, or require a CC configuration change.

Async questions and notices appear as Pi transcript entries so they remain visible when CC collapses tool results. These entries do not add a message to the model's context.

## Install dependencies

Run `npm ci --omit=dev --legacy-peer-deps --ignore-scripts` from this extension directory to install the locked runtime dependencies. Pi supplies the `@earendil-works/*` and `typebox` peers. Keep `assets/persistent-mode.md` and `assets/persistent-mode-astra.md` with the extension.

## Audio and reasoning

Paste a path and ask a question, e.g. `How many voices are in ./meeting.wav?`. On supported Codex models the agent can choose `read_audio` for native listening or an available transcription tool. Mentioning a path alone does not trigger an automatic upload.

On Windows, `/audio`, `read_audio` and `PI_CODEX_WEB_RUN_BIN` accept native paths, `file://` URLs and drive paths such as `/c/`, `/mnt/c/` and `/cygdrive/c/`. On Linux these drive prefixes remain ordinary directories.

With `openai-codex/gpt-6.3-astra` selected, run `/audio "recording.wav" How many speakers are there?` in an idle interactive session. WAV, MP3, M4A, WebM and Ogg recordings go directly to Codex. The extension holds up to 50 MiB of audio in memory per session. Reattach after reload or resume; the saved prompt contains the filename and question, not the recording.

Native video input is unavailable.

`/codex reasoningMode ultra` selects the model's multi-agent effort (`xhigh` on GPT-6.3 Astra) and encourages delegation when Pi exposes `subagent`. `/codex reasoningMode pi` restores Pi's thinking level. These choices follow the current branch independently of speed.

In Pi mode, `change_reasoning` lets supported Astra models raise effort for a phase of work. The user's level is the floor. Pi restores it when the run settles, unless the user has selected another level. Disable this with `/codex autoReasoning off`. Routes that explicitly disable `supportsMidConvoEffort` use request-level effort instead of `configuration_update` items.

`/persistent on` overrides the reasoning level on this branch. In the Pi 1.12 and `pi-cc-extensions` footers, `persistent` takes the place of the normal level. `/thinking` still sets the underlying Pi level. For example, if you select `high` while Persistent is active, the footer continues to show `persistent` until you return to Pi reasoning. `/status` reports the effective level even with an unsupported footer layout.

## Switch Codex speed

Run `/fast` for Fast (`priority`) or `/ultrafast` for Ultra Fast (`ultrafast`). Repeat the same command to return to standard speed, or run the other command to switch tiers. `/fast status` shows the selection. `/fast off` clears either tier.

The `/codex fast` and `/codex ultrafast` commands use the same branch-specific selection. Changes apply to the next request. The footer shows the requested tier. Availability and charges depend on the model and account.

## Codex allowance

In an interactive Codex subscription session, `Codex 5h 75% · 7d 40% left` shows **remaining** allowance, not usage. The footer refreshes every minute and after a turn if at least 15 seconds have elapsed. `/codex usage` opens the full view including reset information. If the status does not fit, use `/ccstyle` to move `codex-usage` to a separate footer line.

The background check uses only the official usage endpoint. It does not request reset credits or use Reserve. It clears the status when data is unavailable or you switch providers. Spark models require a matching allowance. Disable `@calesennett/pi-codex-usage` to avoid duplicate polling and writes to the same status key.

## `web__run` executable

`web__run` needs a standalone `web-run` executable (`web-run.exe` on Windows). To use an existing build, set `PI_CODEX_WEB_RUN_BIN` to its full path before starting Pi. Cargo is not needed to run that executable.

At interactive startup and `/reload`, the extension checks the override, then `<agent-dir>/native/web-run/<revision>/bin/`, then the development checkout. If the checkout exists but has no build, run `cargo build --release -p web-run` there. An invalid override produces a warning instead of a fallback install.

With no executable or checkout, Pi checks `cargo` and `rustc` and builds `web-run` in the background using the [pinned revision](src/tools/web-run/resolve-binary.ts) and `--locked`. The first build needs network access unless Cargo has cached the sources. Pi stays usable during the build. A `web__run` call waits for the same build. Non-interactive sessions build only on first use.

If the Rust toolchain is unavailable, Pi shows one warning instead of installing Rust. Install [Rust](https://rustup.rs/) or set `PI_CODEX_WEB_RUN_BIN` and restart Pi. If the environment is already up to date, `/reload` retries the build.

## Cache diagnostic log permissions

On Windows, new diagnostic logs inherit access permissions from their containing directory, `<agent-dir>/logs/codex-native/`. The extension's `0700` directory and `0600` file modes do not restrict the Windows access control list (ACL). Verify the directory's ACL before enabling file logging on a shared machine.

## Run the tests

From this extension directory, run `node --test "tests/*.test.mjs"`. The tests look for Pi in Bun's global installation (`BUN_INSTALL`, default `~/.bun`), then in `NODE_PATH` when available, including paths set by pnpm's Pi launcher. To select an installation, set `PI_TEST_HOST_ROOT` to its `node_modules` directory or `PI_ROOT` to the `@earendil-works/pi-coding-agent` package directory. `PI_ROOT` takes precedence. The test host must also provide the sibling `pi-ai` and `pi-tui` packages.

From `~/.pi/agent`, run `node extensions/tests/run.mjs pi-codex-native hashline-apply-patch` to include the offline transport and hashline integration tests.
