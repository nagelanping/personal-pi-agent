"""Drive the actual non-bundled CLI in an isolated PTY (Linux, Python 3)."""
import fcntl
import json
import os
from pathlib import Path
import pty
import re
import select
import struct
import subprocess
import tempfile
import termios
import time
from contextlib import contextmanager

here = Path(__file__).resolve().parent
package = Path.home()/'.bun/install/global/node_modules/@earendil-works/pi-coding-agent'

@contextmanager
def terminal(work, path, mode="regular"):
    fd, slave = pty.openpty()
    fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack('HHHH',42,120,0,0))
    args = [here/'pi-edit','--offline','--no-approve','--no-context-files','--no-tools','--no-mcp','--tui-mode',mode,'--session',path]
    env = dict(PATH=os.environ['PATH'], HOME=str(work), PI_EDIT_PACKAGE=str(package),TERM='xterm-256color', LANG='C.UTF-8',TMPDIR=str(work))
    proc = subprocess.Popen(args,stdin=slave,stdout=slave,stderr=slave,env=env,cwd=work,start_new_session=True)
    os.close(slave)
    def step(keys, expected):
        if keys: os.write(fd,keys.encode())
        data = b''
        end = time.monotonic()+7
        while time.monotonic()<end:
            if not select.select([fd],[],[],.2)[0]: continue
            try: data+=os.read(fd,65536)
            except OSError: break
            output = re.sub(r'\x1b\[[0-?]*[ -/]*[@-~]', '',data.decode(errors='replace'))
            if expected in output: return output
        raise AssertionError((expected,output[-2200:] if data else 'empty'))
    try: yield step
    finally:
        if proc.poll() is None: proc.kill()
        proc.wait()
        os.close(fd)

with tempfile.TemporaryDirectory(dir=here) as temp:
    work = Path(temp)
    ext = work/'.pi/agent/extensions'
    ext.mkdir(parents=True)
    (ext/'message-editor').symlink_to(here,target_is_directory=True)
    fixture = '''import { SessionManager } from '@earendil-works/pi-coding-agent';
      const s=SessionManager.create(process.argv[1],process.argv[1]);
      const user=content=>s.appendMessage({role:'user',content,timestamp:1});
      const other=user('visible-original');
      s.appendContextEdit(other,{content:'external-summary'});
      user('change-me');
      s.appendMessage({role:'assistant',stopReason:'stop',api:'mock',provider:'mock',model:'mock',timestamp:2,
        usage:{input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:0,cost:{total:0}},
        content:[{type:'text',text:'later-reply'}]});
      console.log(s.getSessionFile());'''
    path = Path(subprocess.check_output(['node','--import','./resolve-pi.mjs','--input-type=module','-e',fixture,temp],cwd=here,text=True).strip())
    original=path.read_bytes()
    with terminal(work,path) as step:
        step('', 'change-me')
        step('/edit\r','Enter 编辑')
        step('\x1b[A\r','保留后文')
        step('X\r','已保存')
        step('/debug\r','Debug log written')
        rendered, messages = (work/'.pi/agent/pi-debug.log').read_text().split('=== Agent messages (JSONL) ===')
        assert 'change-meX' in rendered and 'visible-original' in rendered and 'external-summary' not in rendered
        assert [json.loads(line)['content'] for line in messages.strip().splitlines()] == [
            'external-summary','change-meX',[{'type':'text','text':'later-reply'}]]
    assert path.read_bytes().startswith(original)
    revision = json.loads(path.read_text().splitlines()[-1])
    assert revision['source']=='message-editor/v1' and revision['replacement']=={'content':'change-meX'}
    with terminal(work,path,'fullscreen') as step:
        output=step('', 'change-meX')
        assert 'visible-original' in output and 'external-summary' not in output
        step('/edit\r','Enter 编辑')
        step('\x1b[A','预览原文')
        step('r','确认恢复')
        step('\r','已保存')
    assert json.loads(path.read_text().splitlines()[-1])['replacement']=={'content':'change-me'}
    with terminal(work,path) as step:
        step('', 'later-reply')
        step('/edit\r','Enter 编辑')
        step('\r','保留后文')
        step('Y\r','已保存')
        step('/edit\r','预览原文')
        step('\r','保留后文')
        # Another SDK writer advances the file while the editor is open.
        external = "import {SessionManager} from '@earendil-works/pi-coding-agent'; SessionManager.open(process.argv[1],process.argv[2]).appendSessionInfo('external');"
        subprocess.run(['node','--import','./resolve-pi.mjs','--input-type=module','-e',external,path,temp],cwd=here,check=True)
        stale = path.read_bytes()
        step('Z\r','冲突')
        assert path.read_bytes()==stale
    assert json.loads(path.read_text().splitlines()[-2])['replacement']=={'content':[{'type':'text','text':'later-replyY'}]}
    print('OK: pi-edit /edit, save, native provenance, reopen, foreign display, restore')
