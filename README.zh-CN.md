# pi-compact-tree

[English](README.md) | 简体中文

Pi 终端界面的紧凑过程视图。agent 的每一步都收成一行：连续的工具调用合并为一句汇总（例如 `Read 2 files, ran 1 shell command`），思考过程收成一行标题，文件编辑则保留 diff。终端滚动历史里只留下实际做过的事，而不会被原始输出刷屏。

![修一个小 bug 时的 pi-compact-tree](https://raw.githubusercontent.com/GhabiX/pi-compact-tree/main/media/compact-tree.gif)

同一段会话，启用插件前后的对比：

![同一段会话：Pi 默认显示 63 行，pi-compact-tree 31 行](https://raw.githubusercontent.com/GhabiX/pi-compact-tree/main/media/compare.png)

## 为什么这样设计

- **只改显示。** 插件只将 Pi 已有的界面内容投影为更紧凑的视图，从不修改 transcript、会话历史或工具执行逻辑。关闭插件即可恢复 Pi 原生界面；RPC、JSON 和 print 模式保持原生。
- **一步一行。** 执行过程按来源顺序平铺为条目：思考、编辑与写文件、provider 错误等提示，以及由连续工具调用组成的组。每个组只显示一句汇总，并为每次失败调用单独留出一行，因此连续读取二十个文件也只占一行。
- **不会远远落后于 agent。** 跟随实时输出时，所有运动共用同一个音乐节拍时钟（♩ = 100，每行一个十六分音符）。流式文本按实际到达速率加上积压量推进；若某个条目尚未开始播放而后面已有新条目排队，则直接以收起后的最终形态进入。模型停止输出后，无论此前积压了多少内容，画面最多只需"当前条目剩余时间 + 一次休止 + 一小节"即可完全跟上。
- **正文仍由 Pi 绘制。** 助手回复、用户消息和诊断信息仍由 Pi 自己渲染，插件只控制显示的行数，因此终端链接、鼠标热区和自动换行均保持原生。

## 特性

- Claude Code 风格的过程条目：运行中的 `●` 呈呼吸闪烁，完成后变绿、失败变红；每组工具调用合成一句汇总，失败的调用单独列在下方。
- 思考过程在 8 行高的窗口内流式播放，结束后收成首个分句作为标题。输入 `/thoughts` 可打开只读浮层，查看当前会话已保存的完整思考内容。
- 编辑和写文件各占一个条目：编辑带一段简短的 diff（`Updated src/price.js with 1 addition and 1 removal`），写文件显示一行（`Wrote 12 lines to src/price.js`）。
- Ctrl+O 沿用 Pi 的快捷键。展开后每个工具块和每段思考最多显示 8 行，编辑的 diff 最多 20 行。
- 无边框输入面板与单行 footer：左侧为 `模型 思考等级 · 目录`，右侧为 `72% context left`。
- 支持 regular 与 fullscreen 终端模式，可在 `/settings` 中运行时热切换；两种模式共用紧凑条目、输入面板与 footer。
- 内置两套主题：`spine-dark` 和 `spine-light`。

## 安装

```sh
pi install npm:@spinejit/pi-compact-tree
```

支持 Pi 的两种终端模式：`fullscreen`（Pi 默认）与 `regular`。可在 `/settings` 中选择，或在 `~/.pi/agent/settings.json` 中设置 `"tuiMode": "regular"` / `"tuiMode": "fullscreen"`。播放过程中也可切换，无需重启会话。

可在 `/settings` 中选择内置主题，或直接配置 `"theme": "spine-dark"`。主题仅在通过包安装后注册，使用 `-e` 直接加载入口文件时不会注册。

请勿与其他重画聊天区的插件（`pi-quiet`、`pi-compact-display`、`pi-compact-ui`）同时使用。若与 `@each1024/pi-mini-mode` 同时加载，请只让其中一个插件提供 footer。

## 原理

条目按来源顺序逐个进入。当前正在播放的条目播完后，画面休止到下一拍，下一个条目才开始进入，因此任何时刻只有最新的条目在运动。每行高度变化耗时一个十六分音符（150 ms），超过 16 行的变化会压缩在一小节内完成。长出与收起共用同一套运动机制。可见播放先核对 Pi 已完成的屏幕内容，拿到回执后再推进；fullscreen 下 Ctrl+O 的展开变化直接到位。

regular 模式中，普通播放保持视口上方已画出的行字节，跨过冻结边界的收起会暂缓。显式 Ctrl+O 冲突、几何重置或聊天重建可触发原生整屏重画。fullscreen 历史仍可寻址，主题或内容变化后可以重新投影。滚离实时输出时，屏外前缀可在文档 buffer 中继续推进，但只有滚回播放前沿且屏幕匹配后才算实际画出。浮层期间既不确认 draw，也不释放屏外进度。

已结算前缀复用原块切片，不合并、不改名，并保留组件 entries 与子树变更 hook；可改写历史失效后会重新投影。当冷块引用未变时，协调器复用静止冷块区间（`StationarySpan`）以省去冷历史的映射表构建、冻结协调、对象重分配与绘制回执扫描，仅保留轻量的引用校验与面向 Pi 布局／diff 的顺序行拷贝。详见 [v2 设计与不变量](doc/DESIGN_V2.md)。

输入面板直接沿用 Pi 自己的编辑器对象，粘贴折叠标记、撤销、历史记录、自动补全和快捷键都照常可用。按 Esc 或提交新消息时，插件在保持 Pi 原生中断和 steer 行为的同时，会立即跳过上一轮尚未播完的显示积压。

## 限制

- regular 模式中，已进入终端滚动历史的部分未必能收起为单行；fullscreen 使用 Pi 的可滚动 transcript，不是终端 scrollback。
- 鼠标路由与滚动仍由 Pi 负责。自动滚动测试不代表跨终端的手动鼠标／选区行为已验证；搜索或选区改变屏幕正文时，不能据此确认播放。
- 极小终端留给聊天、输入与 widgets 的空间有限，不能保证同时显示全部区域。
- Termux、手动鼠标、图片和很大的动态浮层，真实终端覆盖仍有限。

## 0.2.2 修复

- 适配 Pi 1.6.0–1.8.0 的容器布局与只读渲染缓存（`Container.childLines`），同时保持对 Pi 1.3.0–1.5.x（`Container.mouseLayout`）的双版本兼容。

## 0.2.1 修复

- 阻止 queued、running 或 streaming 来源被后面的冷边界提前回收。
- fullscreen 回执核对真实 layout 与最终屏幕正文列；屏外 buffer 进度与实际 draw 分开，浮层期间不发回执。
- 主题／样式变化、原生 `setText` 或组件 `invalidate()` 更新后重投影可改写冷历史；保留 canonical block IDs 与 entries，不生成合成冷块，并在协调与回执扫描中跳过静止冷块区间。
- 模式热切时重绑渲染／输入适配并保留实时 flow 进度；重载清理 hooks、时钟、缓存与终端监听，不叠加 wrapper。

## 兼容性

已在 Pi 1.3.0、1.4.0、1.5.1 和 1.8.0（Node >= 22.19）下测试通过。插件适配 Pi 内部组件结构与两种终端渲染器，Pi 升级后可能需要同步更新本插件。Pi 相关包均声明为 `"*"` peer dependencies。

## 开发

```sh
npm test          # 单元测试，以及在 Pi 真实 InteractiveMode 和虚拟时钟上逐帧检查的场景
npm run test:e2e  # 在 tmux 里用脚本化模型跑真实会话
```

端到端测试需要 tmux，以及 `PATH` 上的 `pi`。测试在 tmux 中启动 Pi，并单独设置 `PI_CODING_AGENT_DIR`，不会改动本机的用户 Pi 配置。`user_stack` 场景只在点名时运行（`node test/e2e/run.mjs user_stack`）：它加载你自己 Pi 设置里的本地包，其中有 SpineTree 时需要 `st` 命令。

## @spinejit 的其他插件

- [pi-btw-cached](https://github.com/GhabiX/pi-btw-cached)：在主会话自己的请求上发起 `/btw` 侧问。
- [pi-background-job](https://github.com/GhabiX/pi-background-job)：后台任务与输出监视，事件发生时自动通知 agent。
- [pi-timeout-policy](https://github.com/GhabiX/pi-timeout-policy)：为 bash、grep、find 提供统一的超时策略。

## 许可证

Apache-2.0，见 [LICENSE](LICENSE)。
