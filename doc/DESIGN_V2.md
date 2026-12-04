# `@spinejit/pi-compact-tree` v2：双模式投影与回执不变量

本文基于原始《第一性原理架构重构设计稿（v2：正交双层架构与双模式统一支持）》，按当前 **0.2.1** 实现修订。它记录实现契约，不把原稿中的优化设想、旧代码量表或旧性能数据当作当前结果。

## 一、两层职责

核心层在两种模式中共用：组件单次实时认领 → `ProjectionCache` 观察／分组／调度／输出 → `FrameCoordinator` 发布与运动。`PaintGate` 管理流速授予、准入与回执；格式化、无边框原生编辑器和单行 footer 也共用。

物理适配集中在 `compact-ui2tree.ts`：

| 模式 | 根与历史 | 回执依据 |
| --- | --- | --- |
| `regular` / `TuiMainScreen` | 以宿主 `previousLines`、`previousViewportTop` 为冻结事实；适配底部六区、弹性空白与鼠标坐标 | 完成渲染后的 `captureRenderState()`，核对宽高、可见范围与正文 |
| `fullscreen` / `TuiAltScreen` + `ScrollView` | 投影根为 `documentContainer`；协调器冻结水位为 0，历史可寻址 | 完成渲染后的 `currentLayout.root`、文档 layout box／clip／lineOffset 与 `getScreenLines()` |

fullscreen 的冻结水位为 0 **不等于实际滚动位置为 0**；不能拿文档 buffer 或语义 publication 充当屏幕回执。插件只改变显示，不改 transcript、工具执行或会话语义。

## 二、核心不变量

### I1：regular 冻结字节；fullscreen 历史可改写

regular 普通播放中，设宿主上帧行数组为 `Lprev`，`V = min(Lprev.length, previousViewportTop)`，则发布行在 `[0, V)` 保持已画字节。`snapshot.ts` / `anchor.ts` 对冻结块顺序、前缀字节与可寻址尾部施加约束；不兼容的自动折叠保留旧块并标记 deferred，不能为追赶动画重写 scrollback。

这不是永不重画：宽高／模式重置、会话或 chat 重建、显式 Ctrl+O 冻结冲突可走原生全量重画路径。Termux 高度 reflow 有保留宿主冻结字节的专门路径。`readFrozen()` 的 `frozen-block` 经 `release()` 释放调度等待，是冻结妥协，不能解释为全文实际显示的新证据。

fullscreen 没有此物理冻结前缀；折叠、主题和内容更新可重新投影可寻址历史。fullscreen 的 Ctrl+O 直接提交展开目标，而非等待高度动画。

### I2：canonical block IDs、entries 与原块切片保留

- 每帧 block ID 非空且唯一，`checkedBlocks()` 强制检查。ID 来自稳定组件 token、容器 layout ID 与语义来源；不是屏幕行号。
- `advanceCold()` 缓存的是已发布前缀的 **原块切片**：逐块添加 `cold: true`，保留每个原 ID、顺序和 `rows` 引用，不 coalesce、不合成 `/cold` 或 `/sealed` 替代块、不跨层 relabel。
- `commitColdPrefix()` 保留 canonical `entries` 与 mutation hooks，只推进冷切点并回收来源的重型 Flow、字素索引、准入／settle／buffer 记录；尾部投影拼回原 `cold.blocks`。
- cold 是可失效缓存，不是不可逆封存。失效重建不使已回收历史重新成为实时播放来源。

此处的“无合成块”专指 **冷前缀转换**。regular 初次接管宿主已画历史仍有 `adopted-history`，高度 reflow／浮层布局也有辅助块；不能声称整个渲染器从不构造辅助 ID。

### M1：未结算来源不能越过冷切点

冷切点位于后续 native 边界之前。regular 还要求该边界在可冻结范围内；fullscreen 可用 `Infinity` 搜索已结算前缀，但生命周期条件完全相同。

`advanceCold()` 遇到以下来源（包括嵌套在 `Container`／`Box`／`MouseRegion` 子树内的后代来源）即停止，不得因零行或后面的通知已稳定就越过它：

- `settled(component) === false`，或 hidden 来源未明确结算（包括 queued tool）；
- process 仍 running，或 Thinking 的 `playbackEnded === false`；
- 实时 prose 的 `ended === false`。

候选前缀还不能含 playback、未清 paint spans，或已发布的 pending／transition 块。典型回归是 `queued tool → native notify → execution_start → error`：工具不能提前退休，执行摘要与失败诊断必须保留。

### M2：实际 draw 与屏外 buffer 严格分离

fullscreen 只有宿主 `doRender()` 完成后，找到 **实际 `currentLayout` 中的文档 box**，并满足以下条件才能 `acknowledge()`：

1. span 有效；settle span 所在块为 stable；
2. span 经 box 位置、累计块高度及 `lineOffset` 映射后，完整落在 clip 和最终屏幕内；
3. 最终屏幕对应正文列与 block 正文一致。比较使用 `hostText()` 的宿主归一化（移除终端控制序列、尾部空白等），按显示列切片，不要求 ANSI 样式字节一致；原生滚动条只可占尾部留白，不能覆盖正文字符。

搜索、选区或闪烁改变最终正文时，即使 publication 相同也不能 ack。regular 同样验证实际已画可见行，而不是只看发布结果。

用户滚离末尾（`isFollowingEnd === false`）且 span 不完整可见时，fullscreen 可调用 **`buffer()`** 释放屏外进度；可见但正文不匹配不走此通道：

- `shown` 是授予前缀，`buffered` 是屏外进度，`drawn` 才是实际绘制回执；已完成（`finished`）的流在屏外因宽度重排改变文本时仅更新 `buffered` 并清除 `drawn`/`finished`，绝不绕过屏幕核对伪造新 `drawn`；
- `flowComplete()` 可接受 buffered，`flowDrawn()` 不可；buffer 不写 `drawn`、不据此设置 `finished`；折叠后的 Thinking 同时保留待补的真实 flow 回执与可被 buffer 释放的 settle 回执，确保后继内容不死锁且时钟正常停表；
- 屏外 settle 存入 `bufferedSettles`，不混入实际 settle 回执；二者都可释放调度等待；
- 滚回播放前沿后，必须重新通过屏幕匹配才能实际 draw ack；后来的真实回执及时间不能被旧 buffer 吞掉。

**overlay 不 ack，也不 buffer**：绘制观察器在浮层存在时直接返回，聊天 publication 保持／取消运动等待关闭。授予或缓存本身从来不等于实际画出。

### I3 / I4：顺序播放与热切换

来源按文档顺序调度，共用 25ms 时钟、150ms 十六分格点与下一拍休止；尚未开始的积压条目可按 final 通道依次进入。可见播放依赖真实回执；fullscreen 屏外 buffer 和 regular 冻结 release 是明确的调度例外，不能再表述为“每次推进都证明全文已画出”。

运行中 `regular ↔ fullscreen` 重绑实际 renderer 的 `doRender`／`invalidate` 观察器和默认编辑器样式，保留语义 `ProjectionCache` 与正在播放的 Flow。**冷缓存重置、旧根协调器 dispose、根帧重建**；切回 regular 还可调用 `resetRenderState()`。因此是进度延续，不是保留全部物理视口状态或旧协调器。

## 三、mutableHistory 与冷缓存失效

`mutableHistory` 仅在 fullscreen 根渲染期间启用。cold 除了校验宽度、expanded 与组件前缀身份，还必须在可改写历史发生以下变化时 `resetCold()` 后重新投影：

- theme 或 `styleEpoch` 改变；宿主 `invalidate` hook 推进样式 epoch；
- 冷组件或其嵌套后代的变更方法触发 `markDirty()`；hooks 递归注册在容器子树上并支持多缓存共享监听，包含工具／消息更新、容器子项增删清空、原生 **`Text.setText`** 及 **`Component.invalidate`**，冷组件的 hook 不会因退休被拆掉；
- 子树中含没有任何受监听方法的裸 native 对象时，顶层条目保留在 `unhookedCold` 列表中按需复核输入变化。

宽度、展开态或前缀组件变化也使缓存失效；Ctrl+O 重投影若字节完全相同可复用旧切片。regular 的样式 epoch 变化本身不强行改写冻结冷字节，不能把 fullscreen 的可改写策略套到终端 scrollback 上。

## 四、重建、重载与清理

实时消息／工具只由首次绑定的组件认领；恢复或重建出的历史组件直接按冷来源显示。`session_compact` / `session_tree` 重置实时认领；检测 chat children 替换后丢弃该聊天缓存并重建根状态，regular 必要时先重置宿主渲染状态。

会话重载／关闭清理 footer、输入样式与终端监听、临时 editor hooks、绘制观察器、motion 定时器、PaintGate 两类 settle／buffer 记录、ProjectionCache 组件 hooks 和根协调器。`Container.prototype.render` 的符号态 wrapper 保留复用，关闭时走原生路径；新模块替换 render closure 和根时钟订阅，不叠加原型 wrapper。`reload` / `new` / `resume` / `fork` 的 session start 请求原生清屏重画。

## 五、验证与非目标

- `test/fullscreen-invariants.test.mjs`：真实 Pi InteractiveMode 的 M1、屏外推进／滚回 draw、原生 setText／主题、canonical IDs、8 行窗口、播放中热切与多次模块重载。
- `test/queue-offscreen.test.mjs`：buffer 与 draw 分离、过期回执拒绝、settle 时间与回收／reset。
- `test/projection.test.mjs`、`test/snapshot-coordinator.test.mjs`：冷切片、hooks、失效、块身份与冻结发布约束。

协调器对连续稳定冷块维护 `StationarySpan`（缓存原块引用、已发布块、累计行高及 `id`／`sources` 集合）：经冷块指针引用恒等校验且与首尾块无 source 重叠时，省去冷历史的 `Map`／`Set` 构建、冻结约束协调、高度过渡推进、对象重分配与 `readPaintRuns()` 回执扫描；新回合进入冷区时增量追加新冷块，冷块因主题切换或内容变更被替换时重建。每帧仍保留冷块指针引用比对与 `materialize()` 的预分配数组顺序行拷贝，宿主 `TuiMainScreen`／`TuiAltScreen` 仍执行自身的布局与终端行 diff，因此不声称严格的渐近 $O(1)$ 总帧复杂度。

自动 layout／scroll 测试不等于跨终端的手动鼠标验证；Termux、图片和复杂动态浮层的真实终端覆盖仍有限。`doc/DESIGN.md` 为旧文档，若与本篇冲突，以本篇及当前实现为准。
