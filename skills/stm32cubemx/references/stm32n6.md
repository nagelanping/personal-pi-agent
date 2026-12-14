## STM32N6：FullSecure 工程的 FSBL GPIO

先检查 `.ioc`：`Mcu.Family=STM32N6`、`Mcu.ContextProject=FullSecure`、`Mcu.Context0=FSBL`。仅在这三项匹配且普通 GPIO 输入或输出确实归 FSBL 使用时，才用 `--fsbl-gpio`。其他上下文、复用信号和 EXTI 不适用。

### NUCLEO-N657X0-Q 示例

以下示例使用 STM32CubeN6 1.4.1 的 `Projects/NUCLEO-N657X0-Q/Templates/Template/Template.ioc`。B1 接 PC13，按下为高电平；蓝灯 LD1 接 PG8，低电平点亮。换板或更改跳线后重新核对原理图和 BSP。

按主文档设置 `MX` 和 `IOC`，在同一个 shell 中执行：

```bash
WORK=$(mktemp -d) || exit 1
OUT="$WORK/project"
uv run --no-project --offline python "$MX" "$IOC" \
  -c 'set pin PC13 GPIO_Input' \
  -c 'set gpio parameters PC13 GPIO_PuPd GPIO_PULLDOWN' \
  -c 'set pin PG8 GPIO_Output' \
  --fsbl-gpio PC13 --fsbl-gpio PG8 \
  --verify 'get gpio parameters PC13 GPIO_PuPd' \
  --verify 'get signal PG8' \
  -c 'project toolchain CMake' --out "$OUT" --generate
```

每个引脚分别指定一次 `--fsbl-gpio`。脚本在保存的副本中同步 `FSBL.Pins`、引脚的 `ContextOwner`、`PinAttribute` 和 `GPIOParameters`，拒绝转移已有归属。重新加载时自动检查归属，其他查询结果须自行核对。单设 `PinAttribute` 可能在重载后变回 `Free`；`set context FSBL GPIO` 也不能分配引脚。

检查 `FSBL/Src/main.c`：PC13 应为 `GPIO_MODE_INPUT`、`GPIO_PULLDOWN`，PG8 应为输出，两者都要有对应的 `HAL_GPIO_Init`。只有端口时钟使能不算完成。检查 PG8 初始电平，低电平会让灯在初始化时亮起。

### 构建与板测边界

在上述模板生成的 FSBL 子目录中构建，不要误选其他上下文：

```bash
cd "$OUT/FSBL" && cmake --preset Debug && cmake --build --preset Debug
arm-none-eabi-readelf -lW build/Debug/Template_FSBL.elf
```

此模板的 `STM32N657XX_AXISRAM2_fsbl.ld` 把名为 `ROM` 的区域放在内部 SRAM（起点 `0x34180400`），数据区从 `0x341C0000` 开始。地址不可照搬到其他工程。板测前确认开发启动模式、向量表、全部 `LOAD` 段及启动代码，排除外存写入和跳转。

确认板测已获授权、目标板唯一且处于开发模式后，核对 `.isr_vector` 和二进制首地址。本模板的 ELF 首个 `LOAD` 段可从 `0x34180000` 开始，而向量表和 `objcopy` 导出的裸镜像从 `0x34180400` 开始。检查镜像前两字为合法栈顶和带 Thumb 位的 `Reset_Handler` 地址，再用向量表基址下载并启动，不要把 ELF 入口当成镜像基址。

```bash
arm-none-eabi-objcopy -O binary build/Debug/Template_FSBL.elf build/Debug/Template_FSBL.bin
od -An -tx4 -N8 build/Debug/Template_FSBL.bin
```

核对通过后，在同一次连接中执行 `stm32_programmer_cli -c port=SWD -w build/Debug/Template_FSBL.bin 0x34180400 -v -g 0x34180400`。

下载校验只证明传输成功。验证运行时，从当前 ELF 获取心跳变量地址，考虑 D-cache 对 SWD 可见性的影响，用 HOTPLUG 间隔读两次。计数不变或读取失败时，停止写入，检查启动模式、连接和程序状态。不要在镜像外写测试值，也不要用复位代替从 RAM 启动。按键变速还须实测按下与松开两种状态。
