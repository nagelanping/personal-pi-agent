"""Drive the actual bundled `pi` CLI in an isolated PTY (POSIX/Linux, Python 3)."""
import sys

if sys.platform == "win32":
    raise SystemExit("terminal-test.py requires a POSIX PTY (run on Linux or WSL).")

import fcntl
import json
import os
from pathlib import Path
import pty
import re
import select
import shutil
import struct
import subprocess
import tempfile
import termios
import time
from contextlib import contextmanager

here = Path(__file__).resolve().parent
bun_root = Path(os.environ.get("BUN_INSTALL") or (Path.home() / ".bun")).expanduser()
pi_bin = os.environ.get("PI_BIN") or shutil.which("pi") or str(bun_root / "bin" / "pi")
ANSI_RE = re.compile(r"\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\))")


def strip_ansi(raw: bytes) -> str:
    return ANSI_RE.sub("", raw.decode(errors="replace"))


@contextmanager
def terminal(work: Path, path: Path, session_dir: Path | None = None, mode: str = "regular"):
    fd, slave = pty.openpty()
    fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 42, 120, 0, 0))
    args = [
        pi_bin,
        "--offline",
        "--no-approve",
        "--no-context-files",
        "--no-tools",
        "--no-mcp",
        "--tui-mode",
        mode,
        "--session",
        str(path),
    ]
    if session_dir is not None:
        args.extend(["--session-dir", str(session_dir)])
    env = dict(
        PATH=os.environ["PATH"],
        HOME=str(work),
        TERM="xterm-256color",
        LANG="C.UTF-8",
        TMPDIR=str(work),
    )
    proc = subprocess.Popen(
        args,
        stdin=slave,
        stdout=slave,
        stderr=slave,
        env=env,
        cwd=work,
        start_new_session=True,
    )
    os.close(slave)

    def step(keys: str, expected: str, timeout: float = 10.0) -> str:
        if keys:
            # Drain any leftover output from the previous step so old frames cannot satisfy the new wait.
            while select.select([fd], [], [], 0)[0]:
                try:
                    if not os.read(fd, 65536):
                        break
                except OSError:
                    break
            os.write(fd, keys.encode())
        data = b""
        output = ""
        end = time.monotonic() + timeout
        while time.monotonic() < end:
            if not select.select([fd], [], [], 0.2)[0]:
                continue
            try:
                chunk = os.read(fd, 65536)
            except OSError:
                break
            if not chunk:
                break
            data += chunk
            output = strip_ansi(data)
            if expected in output:
                return output
        raise AssertionError((expected, output[-2400:] if data else "empty"))

    try:
        yield step
    finally:
        if proc.poll() is None:
            proc.kill()
        proc.wait()
        os.close(fd)


def run_fixture(script: str, *args: str) -> str:
    return subprocess.check_output(
        ["node", "--import", "./resolve-pi.mjs", "--input-type=module", "-e", script, *args],
        cwd=here,
        text=True,
    ).strip()


with tempfile.TemporaryDirectory(dir=here) as temp:
    work = Path(temp)
    sessions_dir = work / "sessions"
    sessions_dir.mkdir()
    ext = work / ".pi/agent/extensions"
    ext.mkdir(parents=True)
    link = ext / "message-editor"
    link.symlink_to(here, target_is_directory=True)

    # Create Session A (primary test session) and Session B (for /resume and /reload-unload tests).
    fixture = """import { SessionManager } from '@earendil-works/pi-coding-agent';
      const [workDir, sessDir] = process.argv.slice(1);
      const user = (s, content) => s.appendMessage({ role: 'user', content, timestamp: 1 });
      const reply = (s, text) => s.appendMessage({
        role: 'assistant', stopReason: 'stop', api: 'mock', provider: 'mock', model: 'mock', timestamp: 2,
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { total: 0 } },
        content: [{ type: 'text', text }],
      });

      const a = SessionManager.create(workDir, sessDir);
      a.appendSessionInfo('primary-session-a');
      const other = user(a, 'visible-original');
      a.appendContextEdit(other, { content: 'external-summary' });
      user(a, 'change-me');
      reply(a, 'later-reply');

      const b = SessionManager.create(workDir, sessDir);
      b.appendSessionInfo('target-session-b');
      const b1 = user(b, 'b-original');
      const origAppend = b._appendEntry;
      b._appendEntry = function (entry) {
        if (entry.type === 'context_edit') entry.source = 'message-editor/v1';
        return origAppend.call(this, entry);
      };
      b.appendContextEdit(b1, { content: 'b-pre-edited' });
      delete b._appendEntry;
      user(b, 'b-second');

      console.log(JSON.stringify({ a: a.getSessionFile(), b: b.getSessionFile() }));"""
    paths = json.loads(run_fixture(fixture, str(work), str(sessions_dir)))
    path_a = Path(paths["a"])
    path_b = Path(paths["b"])
    original_a = path_a.read_bytes()

    # 1. Plain `pi`: edit user message, verify rendered chat + Agent messages + native provenance + foreign display.
    with terminal(work, path_a, sessions_dir) as step:
        step("", "change-me")
        step("/edit\r", "Enter 编辑")
        step("\x1b[A\r", "保留后文")
        step("X\r", "已保存")
        step("/debug\r", "Debug log written")
        rendered, messages = (work / ".pi/agent/pi-debug.log").read_text(encoding="utf-8").split("=== Agent messages (JSONL) ===")
        assert "change-meX" in rendered and "visible-original" in rendered and "external-summary" not in rendered
        assert "Navigated to selected point" not in rendered
        assert [json.loads(line)["content"] for line in messages.strip().splitlines()] == [
            "external-summary",
            "change-meX",
            [{"type": "text", "text": "later-reply"}],
        ]
    assert path_a.read_bytes().startswith(original_a)
    revision = json.loads(path_a.read_text(encoding="utf-8").splitlines()[-1])
    assert revision["source"] == "message-editor/v1" and revision["replacement"] == {"content": "change-meX"}

    # 2. Fullscreen reopen in plain `pi`: edited text renders immediately, restore original works.
    with terminal(work, path_a, sessions_dir, "fullscreen") as step:
        output = step("", "change-meX")
        assert "visible-original" in output and "external-summary" not in output
        step("/edit\r", "Enter 编辑")
        step("\x1b[A", "预览原文")
        step("r", "确认恢复")
        restored = step("\r", "已保存")
        assert "change-me" in restored and "change-meX" not in restored
        step("/debug\r", "Debug log written")
        _, messages = (work / ".pi/agent/pi-debug.log").read_text(encoding="utf-8").split("=== Agent messages (JSONL) ===")
        assert [json.loads(line)["content"] for line in messages.strip().splitlines()] == [
            "external-summary",
            "change-me",
            [{"type": "text", "text": "later-reply"}],
        ]
    assert json.loads(path_a.read_text(encoding="utf-8").splitlines()[-1])["replacement"] == {"content": "change-me"}

    # 3. Repeated /reload does not stack hooks or duplicate writes; assistant reply edit persists once.
    lines_before_reload = len(path_a.read_text(encoding="utf-8").splitlines())
    with terminal(work, path_a, sessions_dir) as step:
        step("", "later-reply")
        step("/reload\r", "Reloaded keybindings")
        step("/reload\r", "Reloaded keybindings")
        step("/edit\r", "Enter 编辑")
        step("\r", "保留后文")
        step("Y\r", "已保存")
        step("/debug\r", "Debug log written")
        rendered, messages = (work / ".pi/agent/pi-debug.log").read_text(encoding="utf-8").split("=== Agent messages (JSONL) ===")
        assert "later-replyY" in rendered
        assert [json.loads(line)["content"] for line in messages.strip().splitlines()] == [
            "external-summary",
            "change-me",
            [{"type": "text", "text": "later-replyY"}],
        ]
    lines_after_reload = path_a.read_text(encoding="utf-8").splitlines()
    added_edits_a = [json.loads(l) for l in lines_after_reload[lines_before_reload:] if json.loads(l)["type"] == "context_edit"]
    assert len(added_edits_a) == 1
    assert added_edits_a[0]["source"] == "message-editor/v1"
    assert added_edits_a[0]["replacement"] == {"content": [{"type": "text", "text": "later-replyY"}]}

    # 4. /resume switch to Session B: renders B's pre-existing edit, edits only B (A untouched),
    #    then uninstalling the plugin and running /reload restores Pi's original raw rendering.
    frozen_a = path_a.read_bytes()
    lines_b_before = len(path_b.read_text(encoding="utf-8").splitlines())
    with terminal(work, path_a, sessions_dir) as step:
        step("", "later-replyY")
        step("/resume\r", "target-session-b")
        step("target-session-b", "target-session-b")
        time.sleep(0.2)
        resumed = step("\r", "b-pre-edited")
        assert "b-second" in resumed
        step("/edit\r", "Enter 编辑")
        step("\r", "保留后文")
        step("Z\r", "已保存")
        step("/debug\r", "Debug log written")
        rendered, messages = (work / ".pi/agent/pi-debug.log").read_text(encoding="utf-8").split("=== Agent messages (JSONL) ===")
        assert "b-pre-edited" in rendered and "b-secondZ" in rendered
        assert [json.loads(line)["content"] for line in messages.strip().splitlines()] == [
            "b-pre-edited",
            "b-secondZ",
        ]
        # Uninstall plugin and /reload: chat must revert to Pi's native raw text while context_edit remains on disk.
        link.unlink()
        step("/reload\r", "Reloaded keybindings")
        step("/debug\r", "Debug log written")
        rendered_after_unload, messages_after_unload = (
            (work / ".pi/agent/pi-debug.log").read_text(encoding="utf-8").split("=== Agent messages (JSONL) ===")
        )
        assert "b-original" in rendered_after_unload and "b-pre-edited" not in rendered_after_unload
        assert "b-second" in rendered_after_unload and "b-secondZ" not in rendered_after_unload
        assert [json.loads(line)["content"] for line in messages_after_unload.strip().splitlines()] == [
            "b-pre-edited",
            "b-secondZ",
        ]

    assert path_a.read_bytes() == frozen_a
    lines_b_after = path_b.read_text(encoding="utf-8").splitlines()
    added_edits_b = [json.loads(l) for l in lines_b_after[lines_b_before:] if json.loads(l)["type"] == "context_edit"]
    assert len(added_edits_b) == 1
    assert added_edits_b[0]["source"] == "message-editor/v1"
    assert added_edits_b[0]["replacement"] == {"content": "b-secondZ"}

    # 5. External writer conflict while editor is open rejects commit without mutating session file.
    link.symlink_to(here, target_is_directory=True)
    with terminal(work, path_a, sessions_dir) as step:
        step("", "later-replyY")
        step("/edit\r", "预览原文")
        step("\r", "保留后文")
        external = (
            "import {SessionManager} from '@earendil-works/pi-coding-agent';"
            "SessionManager.open(process.argv[1],process.argv[2]).appendSessionInfo('external');"
        )
        run_fixture(external, str(path_a), str(sessions_dir))
        stale = path_a.read_bytes()
        step("W\r", "冲突")
        assert path_a.read_bytes() == stale

    print("OK: plain pi /edit, save, restore, repeated /reload, /resume isolation, unload restore, external conflict")
