## 运行环境、资产清单与关联

本手册覆盖环境预检、出口与中转链路、范围基线校验、外部数据源限速查询、资产清单与关联，以及主动探测的参数与噪声控制。产物写入工作区 `recon/` 与 `HANDOFF.md`。

---

### 一、环境预检

每个会话开始前执行一次，结论写入 `HANDOFF.md` 的基线状态，不重复索取已经给过的信息。

#### 1. 工具发现

用 `command -v <name>` 与 `<name> --version | head -1` 确认本机已有工具。工具清单依机器而变，文档不写死路径；确认后把实际路径与版本记入 `HANDOFF.md` 或在 `scripts/` 中固定为变量。

同名工具需核对实际来源，避免调用错误实现。例如 `/usr/bin/httpx` 是 Python HTTP 库的命令行入口，与 ProjectDiscovery 的 HTTP 探测工具同名且参数不兼容；用 `command -v`、`--version`、`pip show httpx` 区分后在脚本中使用绝对路径。

缺关键工具时，列出工具名、用途、获取方式与所需权限，并给出替代做法与能力降级范围。

#### 2. 出口与中转链路

```bash
curl -s --max-time 10 https://api.ipify.org; echo            # 当前出口
env | grep -i -E '^(http|https|all|no)_proxy='               # 代理变量
ss -lntp | grep -E ':(1080|8080|7890|9000)\b' || true        # 本地隧道端口
```

核对出口与工作区 `AGENTS.md` 一致后再发包。代理只在单条命令上指定：

```bash
curl -s --proxy "http://127.0.0.1:7890" --max-time 15 https://target.example.com/
http_proxy=http://127.0.0.1:7890 https_proxy=http://127.0.0.1:7890 curl -s https://target.example.com/
```

不在 shell 中 `export` 代理变量，不改动 `~/.curlrc`、`~/.gitconfig`、系统代理设置、`/etc/resolv.conf` 与路由表。SOCKS 转发使用 `proxychains4 -f scratch/proxychains.tmp.conf` 一类临时配置，收尾删除。

中转节点与隧道链路：

- 中转节点上的监听端口与转发规则记入 `HANDOFF.md`，会话放在 `tmux` 或 `systemd-run` 中保持；临时监听只在评估窗口内存在，收尾关闭。
- 本机侧 SOCKS 或端口转发绑定 `127.0.0.1`，不绑定 `0.0.0.0`。
- 目标域名解析尽量与流量出口一致。经本地 DNS 解析可能暴露来源或得到与出口所在地不同的结果，必要时通过中转节点或隧道侧解析，并记录解析方式。
- 出口链路的版本、证书或响应特征与常规客户端差异过大时，先确认是链路中间层的问题还是目标侧应答，避免把链路异常误判为目标行为。

#### 3. 测试身份与浏览器

核对工作区 `AGENTS.md` 中身份可用性与登录态有效期。需要页面渲染时确认浏览器可执行文件路径与 headless 参数可用，见 `references/browser-and-runtime.md`。

---

### 二、范围基线校验

主动探测前把目标与工作区 `AGENTS.md`（或 `recon/scope.json`）的允许、排除清单对照一次。目标较多时在 `scripts/` 放一个范围校验脚本（`recon/scope.json` 含 `allow`/`deny` 列表）：

```python
# scripts/scope_check.py：allow 命中且 deny 未命中才算范围内
import ipaddress, json, sys, urllib.parse

scope = json.load(open("recon/scope.json"))
raw = sys.argv[1]
host = urllib.parse.urlsplit(raw).hostname if "://" in raw else raw
if host and host.count(":") == 1:
    host = host.rsplit(":", 1)[0]
try:
    ip = ipaddress.ip_address(host)
except ValueError:
    ip = None

def match(entries):
    for e in entries:
        try:
            if ip and ip in ipaddress.ip_network(e, strict=False):
                return e
        except ValueError:
            pass
        if not ip:
            base = e[2:] if e.startswith("*.") else e
            if host == base or host.endswith("." + base):
                return e
    return None

if match(scope.get("allow", [])) and not match(scope.get("deny", [])):
    print("allow", host)
else:
    print("out-of-scope", host); sys.exit(1)
```

目标较多时将完整基线清单放在 `recon/scope.json`，并与工作区 `AGENTS.md` 的范围摘要保持同步。域名目标先解析并核对解析结果；CNAME 指向基线外域名或解析到未列入允许清单的网段时，记为基线外观察项写入 `INDEX.md`，确认后再决定是否加入基线。

---

### 三、外部数据源查询

按对外可见性由低到高的顺序收集：

1. **被动来源**：证书透明日志、DNS 记录、WHOIS 与 ASN、公开网页与代码托管平台检索、公开测绘接口、网页存档。被动来源不向目标发包。
2. **轻量解析**：批量解析存活域名并剔除泛解析噪声（`dnsx` 一类工具或脚本）。
3. **主动探测**：端口存活、HTTP 存活与指纹。探测前按工作区 `AGENTS.md` 设定预算，原始输出落盘到 `recon/` 或 `evidence/`。

```bash
curl -s "https://crt.sh/?q=%25.example.com&output=json" | jq -r '.[].name_value' | sort -u > recon/crt-hosts.txt
dig +short example.com A; dig +short example.com MX; dig +short example.com TXT
```

每条发现记录来源工具与查询条件。公开测绘平台结果常有延迟与遗漏，与证书透明日志、DNS 交叉后再判断覆盖程度。

带配额的外部 API 在 `scripts/` 写统一客户端并落盘缓存，要点如下：

- Key 只从环境变量读取（如 `FOFA_KEY`），不写进脚本、文档或报告。
- 单进程串行，请求间隔不低于平台限额（免费或低档套餐常见 1 秒 1 次）；遇 HTTP 429 或限速错误码指数退避，不立即重试；最后一次失败后不再等待。
- 结果按查询哈希缓存到 `recon/<source>/`，重复查询先读缓存；优先精确语句（域名、证书、组织），限制页数与条数。
- 配额耗尽或被限速时切换数据源，不在同一接口上反复重试。

---

### 四、资产清单与关联

#### 1. 资产记录（`recon/assets.jsonl`）

每行一条 JSON，按 `kind` 与 `value` 去重，重复发现时合并 `source` 与证据路径，保持幂等：

```json
{"id":"a-0003","kind":"service","value":"https://203.0.113.10:8443","source":"active","tool":"httpx","in_scope":true,"confidence":"high","first_seen":"2026-12-18","evidence":"recon/httpx-20261218.jsonl","fingerprint":{"status":200,"title":"Portal","server":"nginx","tech":["vue","nginx"]}}
```

- `kind`：`domain`、`ip`、`cidr`、`url`、`service`、`cert`、`account`。
- `source`：`passive`、`active`、`manual`。
- `confidence`：`high` 直接观测，`medium` 间接推断（如证书 SAN），`low` 待确认线索。
- `in_scope`：对照工作区 `AGENTS.md` / `recon/scope.json` 的校验结果；基线外资产仍记录，标注后不主动交互。

#### 2. 关联关系（`recon/edges.jsonl`）

按 `(type, from, to)` 去重：`resolves`（域名到 IP）、`cname`、`contains`（网段到 IP）、`exposes`（IP 到端口与服务）、`shares_cert`（共享证书 SAN）、`redirects`。规模不大时用脚本在收口时生成汇总表写入 `recon/notes.md`，不需要图数据库。

悬空记录核对：对每条 `cname`，确认目标是否仍指向被业务占用的云资源或托管服务；指向已释放、可被第三方登记的地址时按资产归属类候选记录，验证方式与撤销步骤写入 `findings/`。需要在外围资源上登记记录时，仅在基线包含该地址时进行，否则只记录观察。

#### 3. 指纹与优先级

HTTP 探测的 JSONL 保留原始字段：URL、状态码、标题、服务器头、技术栈、内容长度、证书摘要。技术栈与版本只作线索，结合页面特征、静态资源路径或错误页交叉确认，不据单一指纹判定版本。

盘点完成后在 `recon/notes.md` 标注高关注端点：管理入口、上传与导入导出、回调与 Webhook、调试与监控、接口文档、旧版本前缀（`/v1`、`/old`、`/test`），并写明未覆盖的网段、域名与原因。

---

### 五、主动探测与噪声控制

主动动作按由轻到重执行：连通性确认、服务与版本探测、定向内容检查、模板化检测、参数与输入变体验证。每一步把完整命令行与原始输出（JSONL 或文本）写入 `recon/` 或 `evidence/`，文件名带日期或流水号。

参数起点如下，按现场响应调整并在工作记录中注明改动：

| 动作             | 并发   | 速率         | 说明                               |
| ---------------- | ------ | ------------ | ---------------------------------- |
| HTTP 存活与指纹  | 10–20 | 10–20 req/s | 先单目标确认再批量                 |
| 模板化检测       | 15–25 | 30–50 req/s | 优先按指纹限定模板范围             |
| 目录与文件枚举   | 20–40 | 50–80 req/s | 限制递归深度，后缀覆盖备份与配置类 |
| 登录入口逐步尝试 | 1–4   | 顺序请求     | 控制失败次数，避免触发账户锁定     |

出现 429、连续 403、响应时间显著升高或服务错误页时降低速率或停止该类动作，把现象记入 `INDEX.md` 的已排除路径或阻塞项。

噪声与痕迹控制要点：

- **上下文一致**：同一身份的请求保持 Cookie、会话、User-Agent 与语言头一致，不混用多身份或多种工具指纹访问同一资源。工作区 `AGENTS.md` 对流量标识有约定时按约定执行；工具默认指纹与目标常见客户端差异明显时改用手动头，并把所用头记入 `HANDOFF.md`。
- **节拍与分段**：按预算与承载能力设定并发和间隔，避免瞬间突发与无间隔重复请求；分段执行时在记录中注明起止时间。
- **最小必要**：能用一个请求说明的问题不重复尝试；提取到的数据只取证明问题所需的范围，不全量导出。
- **可识别与可逆**：测试账号、上传文件、测试记录使用带唯一前缀的值（如 `eval_<runid>_`），在 `INDEX.md` 登记，按约定期限删除或关闭。
- **噪声隔离**：主动探测集中在本次评估的出口与中转链路，不借用无关的共享账号或公共出口；收尾时关闭临时监听、隧道进程与记录型代理。

---

### 六、模拟服务与占位实现识别

演示用模拟服务或占位实现容易被误当作真实资产，应在其中投入时间前识别。命中以下多项特征时降低优先级并做对照核验：

- **服务与指纹矛盾**：banner、版本号与技术栈和页面、证书、历史测绘记录不一致。
- **应答模式异常**：目录枚举几乎全部返回相同模板或长度，任意无效参数得到结构一致的“成功”响应，响应时间带人工延迟或固定节拍。
- **内容痕迹**：页面缺少正常静态资源、登录跳转与历史缓存特征；显眼位置放置下载、命令执行或凭据输入入口；返回不合业务逻辑的完整文件、凭据集或提示性文本。
- **网络关系异常**：证书主体或 SAN 与域名、资产关系对不上；解析地址属于与其余资产无关的网段；仅对特定来源或请求头响应，对照组来源不通。
- **交互深度异常**：试探几步即得到完整权限或大范围数据，且没有与业务规模匹配的访问控制与数据关联。

核验方式：设置对照组（正常业务路径、无效参数基准、不同会话或来源），对比响应结构、长度、耗时与数据一致性；结合被动收集的证书、DNS 历史、测绘记录与页面引用关系交叉判断。命中特征后停止在该方向继续投入，把目标、特征、对照组结果与证据路径写入 `INDEX.md` 的观察或已排除路径，并在报告中单列说明；不对其做写入类操作或触发回调、外联，以免产生无法解释的状态变化和噪声。
