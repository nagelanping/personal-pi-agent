# STM32N6 Neural-ART

## 生成与检查

以下命令适用于本机 ST Edge AI Core 4.1。将 `MODEL` 设为模型的绝对路径，先检查 `neural_art.json` 中的配置名及 `.mpool`。使用内部存储器配置仍须核对地址，它可能包含 CPU 正在使用的 SRAM。

```bash
AI=/opt/ST/STEdgeAI/4.1
CLI="$AI/Utilities/linux/stedgeai"
CFG="$AI/Utilities/linux/targets/stm32/resources/NPU/STM32N6xx/neural_art.json"
WORK=$(mktemp -d) || exit 1
(cd "$WORK" && "$CLI" generate -m "${MODEL:?}" --target stm32n6 \
  --st-neural-art "internal-memories-only--default@$CFG" --output hw)
```

显式传 `配置名@配置文件`。只传配置名时，本机曾报 `NoneType ... get_device`。生成成功后检查 `hw/network.c` 中所有 epoch 的 `.flags`，排除 `last_eb`。须有实际计算块，且每个计算块都是 `pure_hw`，才可称该图全硬件映射。`LL_Convacc_Init` 说明使用了卷积单元，不排除其他节点使用 CPU。见到 `EmbedNets`、软件调用或混合块时，逐个检查其对应的节点。

## 内部 SRAM 部署

1. 按 `network.c` 的实际地址、偏移、长度和输出布局，与 ELF 的 `LOAD` 段、堆栈及其他运行缓冲区比对。核对每个 `network_atonbuf.*.raw` 对应的内存池和装载地址。换模型或配置后重新检查。不要把默认配置生成的外部存储镜像当成 SRAM 权重。
2. 参照同版本 `Projects/STM32N6570-DK/Applications/hello_world` 的运行库调用，不照搬 DK 的外设或存储初始化。按实际需求使能 NPU、对应 SRAM 时钟及供电，配置 RIF 主从访问权限。明确 CPU 与 NPU 的缓存一致性策略。
3. LL_ATON 裸机轮询示例使用 `LL_ATON_PLAT_STM32N6`、`LL_ATON_OSAL_BARE_METAL` 和 `LL_ATON_RT_POLLING`。先装载权重并初始化运行库和网络，每次运行前重置执行计划、填入输入，调用 `LL_ATON_RT_RunEpochBlock` 至 `LL_ATON_RT_DONE`。实际应用应有超时及故障处理。重置执行计划与重置模型业务状态是两件事。
4. NUCLEO-N657X0-Q 的 RAM 启动方法见 [CubeMX N6 参考](../../stm32cubemx/references/stm32n6.md)。用当前 ELF 定位结果变量，取回完成标志、实际步数和错误数。下载校验不能证明推理正确。

## 高阶用法：按数据依赖拆分与底层优化

- **异构动态路由**：单个递归网络可把稠密突触计算交给 NPU，让 M55 维护神经元状态；已有事件列表时结合 Helium 稀疏累加，按实际活动率比较完整时间步（含清零、布局转换、缓存维护与状态更新），不照搬其他模型的切换阈值。
- **单 Epoch 固定图零重配快触发**：Neural-ART 的 `CTRL` 寄存器将 `CLR`（清流水线状态）与 `CONFCLR`（清配置寄存器）分离。标准 `LL_ATON_End_EpochBlock` 每次都执行 `CONFCLR` 并销毁 `STRSWITCH` 路由；对单计算块、固定 I/O 与权重地址的迭代场景，可首次完整初始化后快照各单元 `CTRL` 配置位，后续每步仅用保留配置位的 `CLR=1` 软复位并写 `EN=1` 热重触发（勿直接调用基于 `CTRL_DT` 写入的 `ATON_DISABLE_CLR` 宏，它会抹除 `STRENG` 配置位）。
- **异步双缓冲**：对互不依赖的输入，可用自管 I/O 双缓冲和异步执行。等运行库确认完成后再复用缓冲区；中断次数不能代替完成状态。相邻时间步依赖同一份反馈时，先完成反馈再提交。
- **时钟与计时核查**：CubeMX 默认模板可能将 `IC6`（NPU）与 `IC11`（AXISRAM3~6）设在较低分频（如 300 MHz / 400 MHz），评估硬件执行耗时前须核对 `SystemClock_Config`。`-O3` 下用 DWT 计时须同时加 `__DSB()` 与编译器内存屏障（`__asm volatile("" ::: "memory")`），防止 `memcmp` 等纯函数被重排进计时区间。

本机实验、复现与路线图入口：`~/STM32Cube/N657NPU/AGENTS.md`、`reports/n6-snn.md`、`reports/n6-snn-fast.md`、`ROADMAP.md`。
