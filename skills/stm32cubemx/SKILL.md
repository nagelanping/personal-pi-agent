---
name: stm32cubemx
description: 使用传统 STM32CubeMX CLI 查询 MCU 引脚、外设模式和参数，配置 .ioc、时钟树、GPIO、串口、DMA、PWM 和工程上下文，生成并检查初始化代码。用于 CubeMX 配置、自动化和生成错误排查。不适用于 CubeMX2 的 .ioc2、单纯的应用代码修改或烧录调试。
compatibility: Linux，STM32CubeMX 6.19.0 的 -qi 接口，图形会话，GNU timeout，Python 3 和 uv。
---
## STM32CubeMX

先确定目标板、芯片封装和工程使用的固件包。优先选用项目的 `.ioc`；新工程可从已安装的 `STM32Cube/Repository/STM32Cube_FW_*/Projects/<板名>/Templates/` 选择匹配的模板。多份模板的启动方式或安全域不同时，根据项目需求选择，无法判断时询问机主。

### 查询当前芯片

将 `MX` 设为本技能目录下 `scripts/mx.py` 的绝对路径，`IOC` 设为所选工程文件。以下命令以 TIM2 为例，外设名和参数名须以当前目标的查询结果为准。

```bash
uv run --no-project --offline python "$MX" "$IOC" --explore --params TIM2 --params TIM1 --find period --details \
  -c 'get modes TIM2' -c 'clock get hclk'
```

脚本在一个 `-qi` 会话中按顺序执行各条 `-c`，输出逐行 JSON。每次调用都重新载入 `.ioc` 副本。先核对首行的 `cpn`、`package` 和 `board`；模板的板名可能为空。`--params` 按实例名精确匹配，避免 CubeMX 把 TIM2 匹配到 LPTIM2。`--find` 按参数名筛选，`--details` 显示类型、范围、可选值和生效条件。参数出现在数据库中不代表当前模式允许修改。

| 目标         | 查询命令（占位符须替换）                                                             |
| ------------ | ------------------------------------------------------------------------------------ |
| 引脚与复用   | `get functions <pin>`、`get possible remaps <signal>`、`get signal <pin>`      |
| 模式和上下文 | `get modes <ip>`、`get mapped modes <ip>`、`discover mode context <ip> <mode>` |
| 时钟         | `clock get-all <关键词>`、`clock get <元素>`、`clock get hclk`                 |
| 参数回读     | `get ip parameters <ip> <参数>`、`get gpio parameters <pin> <参数>`              |
| DMA 请求     | `dma available_periph_requests <ip>`、`dma list_all`                             |

### 配置与验证

按原理图和 BSP 核对板载信号、上下拉、有效电平和调试引脚。自动映射的串口未必连接到 ST-LINK 虚拟串口。对多上下文工程，先核对 `.ioc` 中的 `Mcu.Context*` 和各上下文的 `IPs`。仅在需要时使用 `set context <上下文> <ip>`，再执行 `set mode safe <ip> <模式>`。不要把所有外设批量分配给同一个上下文。

使用 `set pin <pin> <signal>`、`set gpio parameters <pin> <参数> <值>` 或 `set ip parameters <ip> <参数> <值>`。若通用 DMA 命令没有列出所需请求，查询实际 DMA 控制器的模式和通道参数。设置时钟前检查 `possibleValues`、`disabledValues` 和 `setCommand`，修改后回读频率及 `outputFrequencyValid`。命令语法以本机 `stm32cubemx --help` 为准。

普通 GPIO 的引脚归属与外设上下文不同。按 `.ioc` 中的 `Mcu.Family` 查阅 `references/<小写系列名>.md`（若存在），在配置前核对适用条件。不要跨系列套用引脚归属字段。

### 保存与生成

以下示例将当前配置生成为 CMake 工程。要修改配置，在同一次调用中添加 `-c`，用可重复的 `--verify` 指定保存后要回读的查询。

```bash
WORK=$(mktemp -d) || exit 1
OUT="$WORK/project"  # 由脚本创建，不能直接传入已存在的 WORK 目录
uv run --no-project --offline python "$MX" "$IOC" \
  -c 'project toolchain CMake' --verify 'clock get hclk' \
  --out "$OUT" --generate
```

省略 `--out` 时仅在临时副本中演练。指定 `--out` 会保存配置；`--generate` 另行生成代码，遇到警告即停止，不自动下载固件。脚本只复制 `.ioc`，不复制用户代码或外部依赖。仅处理可信工程，生成前检查自定义路径及生成钩子。失败时输出目录可能留有部分文件，重试须使用新目录。

`--out` 保存后会启动独立会话重新加载，再执行各条 `--verify` 查询和可选的生成。查询成功不代表值符合预期，须自行比对。只读探索可用 `--explore`，查询遭拒后继续，最后以非零状态报告失败。配置模式遇错即停。每个会话限时 180 秒。超时先检查图形会话、模态对话框和固件包，不自动确认许可或忽略生成警告。

### 检查产物

核对保存后的引脚与上下文、生成的初始化代码及工程文件。GPIO 须检查模式、电平、上下拉及初始化调用。DMA 须核对请求、传输方向和句柄关联；PWM 须核对定时器输入频率、分频、周期和比较值。

CMake 工程可能同时包含 GCC 和 Clang 工具链文件。按所选预设在 `CMakePresets.json` 中的 `toolchainFile` 确认编译器。按项目要求编译，分别报告配置、生成、编译和板端验证结果。未经授权不覆盖原工程、不操作硬件。
