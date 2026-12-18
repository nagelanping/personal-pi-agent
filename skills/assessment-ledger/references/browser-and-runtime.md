## 渲染页面抓取与运行时观察

本手册用于需要浏览器渲染才能拿到内容的场景：单页应用（SPA）的 DOM 与路由、登录后界面触发的接口、截图留证，以及页面交互过程中的请求记录。产物写入 `recon/` 与 `evidence/`。

---

### 一、隔离与清理

浏览器进程使用工作区内的独立配置目录（如 `scratch/browser-profile-a`），不复用宿主机的日常浏览器配置，也不读取其中的 Cookie 与历史记录。

- 每个测试身份对应一个独立的配置目录，不同身份不共用同一目录。
- 收尾时关闭进程，按需保留截图与抓取产物；配置目录含会话 Cookie，删除或在约定位置存放并限制权限。
- 远程调试端口只在需要时开启，绑定 `127.0.0.1`，用完关闭，不暴露到外部网卡。
- 代理通过启动参数 `--proxy-server=...` 指定，仅对当前进程生效，不改动系统或用户级代理设置。
- 页面内容与下载的脚本视为不可信数据。只把脚本当文本解析，不在宿主机用 Node 或其他运行时执行；不在宿主浏览器中直接打开目标返回的未知文件。

---

### 二、无头浏览器基础用法

以 Chromium 或 Chrome 的命令行为例，路径以本机实际可执行文件为准：

```bash
CHROME=$(command -v chromium || command -v chromium-browser || command -v google-chrome)
FLAGS="--headless=new --no-sandbox --disable-gpu --disable-dev-shm-usage --virtual-time-budget=8000"

# 渲染后的 DOM
"$CHROME" $FLAGS --user-data-dir=scratch/browser-profile-a \
  --dump-dom "https://target.example.com/" > recon/page.html 2>/dev/null

# 仅取纯文本
"$CHROME" $FLAGS --user-data-dir=scratch/browser-profile-a \
  --dump-dom "https://target.example.com/" 2>/dev/null \
  | python3 -c "import sys,re;h=sys.stdin.read();h=re.sub(r'(?is)<(script|style).*?</\1>',' ',h);print(re.sub(r'<[^>]+>',' ',h))" \
  | head -200

# 截图留证
"$CHROME" $FLAGS --user-data-dir=scratch/browser-profile-a \
  --window-size=1440,900 --screenshot=evidence/page-$(date +%Y%m%d-%H%M%S).png \
  "https://target.example.com/" 2>/dev/null

# 生成 PDF
"$CHROME" $FLAGS --user-data-dir=scratch/browser-profile-a \
  --print-to-pdf=evidence/page.pdf "https://target.example.com/" 2>/dev/null
```

必要时加上 `--proxy-server=http://127.0.0.1:7890`。只需要静态文本时，可用 `--blink-settings=scriptEnabled=false` 降低脚本执行带来的不确定性。

---

### 三、登录态与交互操作

- **登录态复用**：在隔离配置目录中完成一次交互登录，后续命令复用同一 `--user-data-dir`；或从测试身份处取得会话 Cookie，以请求头形式传给脚本工具。Cookie、Token 不写入文档，只记引用名。
- **需要点击、填表、多步交互或等待异步渲染时**，优先使用本机已有的浏览器自动化工具（如 computer-use 类工具或浏览器命令行工具）；纯 CLI 抓取无法覆盖交互流程时，再考虑 Playwright 一类的脚本化方案，并用独立配置目录与隔离的浏览器实例。
- 每次截图在 `evidence/` 留一条说明，记录 URL、UTC 时间、测试身份、出口、视口大小与操作步骤；证据文件与问题项 ID 对应。

---

### 四、运行时接口与请求记录

#### 1. 由渲染结果提取接口线索

`--dump-dom` 只能得到最终 DOM，脚本内的静态路径仍需从前端脚本中提取。把页面引用的脚本按内容哈希命名保存到 `recon/js/`，再用脚本批量提取路径并核对条目数：

```bash
mkdir -p recon/js
# 从已保存的 page.html 取 <script src>，逐个下载（示例）
grep -oE "<script[^>]+src=['\"][^'\"]+['\"]" recon/page.html \
  | sed -E "s/.*src=['\"]([^'\"]+)['\"].*/\1/" | sort -u > recon/js-urls.txt
while read -r u; do
  case "$u" in http*) url="$u";; //*) url="https:${u}";; /*) url="https://target.example.com${u}";; *) url="https://target.example.com/${u}";; esac
  name=$(printf '%s' "$url" | sha1sum | cut -c1-12)
  curl -s --max-time 20 "$url" -o "recon/js/${name}.js" < /dev/null
done < recon/js-urls.txt
```

提取脚本输出到 `recon/api_static.txt` 与 `recon/routes.txt`。正则提取的置信度为 `static-callsite`；结合 schema 定义与调用点上下文的为 `static-schema`；仅按命名猜测的为 `inferred`。

#### 2. 记录页面触发的请求

逐页触发核心流程（导航、列表、筛选、弹窗、导入导出），记录方法、路径、参数、Content-Type、状态码与响应结构。记录方式按可用工具选择：

- 浏览器自带网络日志：`--log-net-log=evidence/netlog-<id>.json` 捕获请求元数据（文件较大，收尾时提取摘要后删除或压缩）。
- 本地记录代理：对评估范围内的流量使用工作区临时配置的记录型代理（如 mitmproxy 类工具，监听 `127.0.0.1`，CA 证书只装到隔离浏览器配置目录），输出写入 `evidence/` 或 `recon/`。
- 浏览器自动化脚本的请求事件监听：在脚本中把请求与响应摘要写成 JSONL。

后端数据不足、登录后页面无法展示时，可以用结构正确的本地模拟响应触发界面交互，观察前端发出的请求。此类请求须在记录中标注哪些响应来自本地模拟，不能与真实服务端响应混同。

合并去重后的接口清单写入 `recon/endpoints.json`，字段包含方法、路径、参数名与位置、Content-Type、来源（`static-callsite`、`static-schema`、`inferred`、`runtime`）、置信度与证据路径。
