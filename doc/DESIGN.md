# pi-compact-ui2tree (`@spinejit/pi-compact-tree`)

支持 Pi `regular` 与 `fullscreen` 双模式的 Claude Code 式过程条目、SpineCodex 风格无边框输入面板，以及显示模型／目录／剩余上下文和其他扩展状态的 footer。插件只投影显示，不改变 Pi 的 session history、工具执行状态或 Spine 语义树。

## 用途与安装

```bash
pi install /data/spinetree/plugins/pi/pi-compact-ui2tree
```

已在 Pi 1.1–1.5（含 `regular` 与 `fullscreen` 两种 `tuiMode` 及运行中通过 `/settings` 动态切换 `regular <-> fullscreen`）完成验证。在 `/settings` 选择随包的 `spine-dark` 或 `spine-light`，也可在 `.pi/settings.json` 设置 `"theme": "spine-dark"`。仅通过 `-e` 加载入口文件不会注册主题。

改代码后在 Pi 里 **`/reload`** 即可加载新版本。Pi 的 `/reload` 先移除扩展 UI、清屏重画并重建聊天组件。`/new`、`/resume`、`/fork` 同样会重建聊天组件，但 Pi 不清屏。插件在 reason 为这四种之一的 `session_start` 里请求一次清屏全量重画，由当前模块画出新文档；会话内原地清空重建聊天容器（如上下文压缩 `/compact`、`/tree` 分支跳转、`rebuildChatFromMessages`）时同样丢弃旧缓存与旧协调器状态，`regular` 模式下若已有内容滚入回滚区则重置宿主渲染状态触发原生清屏重画，且重建的历史条目按冷历史直接落定、不重新播放，压缩前的内容也不会留在屏幕上。会话边界与 `regular <-> fullscreen` 模式切换边界丢弃旧视口根帧，保持语义投影缓存隔离或无损延续。输入样式在实际默认编辑器对象上更新，停用后恢复原生显示。Pi 自己的 reload 会清除大段粘贴标记的展开映射，有这类未提交草稿时先处理草稿。`Container.prototype.render` 只包装一次，reload 不替换原型，也不会包住其他插件后加的包装；不委托原方法的 renderer 替换不在支持范围内。

不能与 `pi-quiet`、`pi-compact-display`、`pi-compact-ui` 叠加。若同时加载 `@each1024/pi-mini-mode`，应只让一个插件提供 footer；否则最终显示取决于加载顺序。

## 显示与操作

```text
 ● Inspect the files
 ● Read 2 files, ran 1 shell command
   ⎿  Bash(npm test) · Error: Command exited with code 1
 ● Edit(src/a.ts)
   ⎿  Updated src/a.ts with 1 addition and 1 removal
       11   const a = 1;
      -12   const b = 2;
      +12   const b = 3;
 ● Run the checks
 ● Ran 1 shell command
   ⎿  Bash(npm run check)
      checking types…
```

显示照 Claude Code：过程按来源顺序平铺成条目，条目之间空一行。条目有四种：Thinking；edit/write（diff 展开）；provider Error 与 Cache miss 等提示；其他工具调用。其他工具调用连续出现时（可以跨消息，中间没有可见正文、Thinking 或修改）合成一个「组」。手动 `!` bash 也是工具条目。`spine_spawn` 保留专用 renderer。圆点统一为 `●`：进行中的条目在灰阶上呼吸（余弦，1200ms 一周期），完成的工具绿色，失败红色，收起的 Thinking 暗灰，提示用 `!`。过程文字最多 100 列。

**Thinking。** 标题是正文第一个分句：跳过开头的 Markdown，最多 10 个词，被词数截断才加 `…`。播放时标题在圆点后逐字写出，其余正文从下一行起流动，最多 8 行。来源结束、全文实际画出后，正文自上而下卷入标题，只留一行标题；标题全程不变。

**组。** 第一行是 Claude Code 措辞的汇总句，如 `Read 2 files, ran 1 shell command`。之后每个失败调用一行，codemode 脚本里失败的内层调用也算。最后是当前调用及其结果块：运行中显示末 4 行，完成后显示前 3 行和 `… +N lines`。每个调用依次：长出，预览到下一拍，卷入汇总，然后下一个调用长出。还没开始的调用如果后面已经有更新的调用在排队，就直接计入汇总，所以成批的调用只播放最新一个，显示不会越拖越远落后于 agent。组后面出现可见内容，或不会再有调用加入时（agent 已 settled，或这是历史），最后一个调用卷入，整组收起。

**edit/write。** 调用行下面是结果句：`Updated <path> with A additions and R removals`，或 `Wrote N lines to <path>`。edit 的 diff 保持展开：每处改动前后各 2 行上下文，跳过的部分用一行暗色 `⋯` 表示，最多 20 行。

**正文。** 助手正文、用户消息、诊断和普通报告由 Pi 原生绘制，保留 OSC 区域标记和鼠标布局。实时助手正文按到达速度流动：Pi 照常排版全文，插件只显示已放出的前缀，前沿行逐字出现。跟在实时条目后面的原生正文，按节拍从左到右扫入。用户消息、历史和提示即时显示。

**顺序与节拍。** 条目按来源顺序逐个进入。一个实时条目停稳后（Thinking 播完并收起、调用长完、组收起，以实际绘制回执确认），休止到下一拍，后面的条目才进入；同一时刻只有最新的条目在动。一个实时条目还没开始、后面已经有条目在等，就直接以最终形态进入：Thinking 只有标题行，edit/write 是结果块，组是汇总，正文是全部行。这些条目和后面最新的那个一起成为一段：依次长出，一次只长一块，整段最多一小节；最新的条目等这一段画完、休止到下一拍后才播放。已经开始的条目照常播完。所以无论积压多少条目，模型结束后显示最多再用「当前条目剩余时间 + 一次休止 + 一小节」。节拍取巴洛克的拍子划分，常数只有速度：♩=100，一拍 600ms，一行一个十六分音符（150ms）。n 行的运动用 n 个十六分音符，超过 16 行时压进一小节。运动起点对齐到十六分格点，目标变化时从当前画出的高度重新起步。长出时，进入的行在自己那个十六分里从左到右扫入；收起时，离开的行显示不到一半时变暗。

**流速。** Thinking 与实时正文的速度等于来源的到达速度（按 1s 时间加权）加上积压 ÷ 1s，下限 10 token/s（一个汉字或四个其他字符算一个 token）。每次授予：Thinking 按当前段落的实际排版最多多一行，换行单独授予；正文授予到下一行行尾。都保持完整的 grapheme。来源发生非前缀改写时，回退到公共前缀继续。

Ctrl+O 由 Pi 处理：每个 Thinking 正文、每个工具块（调用输入、内层调用和输出合在一起）最多显示 8 个屏幕行，与 Thinking 播放窗口共用 `BODY_ROWS`，超出部分折成一行「… +N lines」；运行中的工具保留末尾，其余保留开头；edit/write 的 diff 仍最多 20 行（`DIFF_ROWS`）。冻结历史保留实际画出的字节，无法原地重写；Ctrl+O 的结果在到位之前有块被暂缓（要改的行已冻结，或超出可寻址尾部）时，插件请求一次清屏整帧重画，和 Pi 自己改到视口之上时一样，屏幕随即显示新状态；这一帧里的高度变化直接到位，Thinking 和正文照常按流速播放。结果到位之后，后来条目的暂缓与 Ctrl+O 无关，不重画。`/thoughts` 通过官方只读浮层回看本会话分支已保存的完整 Thinking：↑↓／PgUp／PgDn 翻页，←→ 切换消息，Home／End 到首尾，Esc 关闭。`/thinking` 仍是 Pi 原生的思考等级命令；Ctrl+T 不重复投影 Thinking。provider Error 的原生诊断只保留一次。

## 输入与底部

输入区使用无横线背景面板，空输入时最少3行，上下各留1行，正文左侧2列并显示 `›`。空输入提示 `Ask Pi to do anything` 只参与显示，不进入草稿。streaming 时，同一个 Pi working indicator 放到面板上方：

```text
Ү Resonating (2m 40s • esc to interrupt)
```

保留实际 Pi 默认编辑器对象、输入处理和输入状态，只适配显示与鼠标坐标。安装、卸载和模块重装不调用 `setText`，粘贴展开映射、撤销、历史、补全和快捷键都保留（Pi 自己 reload 时清除粘贴映射的问题除外）。其他自定义编辑器原样回退。working 通过公开 API 提供 marker 与 `Resonating`；Pi 按2.7秒周期播放生长、停留和回落，重复帧适配其25ms帧间隔，阶段边界误差不超过10ms。耗时支持秒、分、小时，retry/compaction仍使用原生 indicator，不新增 loader 或动画计时器。原生 agent 结束后会移除工作标记，即使界面还有内容正在播放，也不冒充模型仍在执行。

Esc 保持 Pi 的原生中断语义；成功提交消息按原生 prompt／steer 路径处理，并及时跳过旧来源的显示积压。普通打字、遮罩或补全取消、失败提交不会跳过正文。主动跳过不算全文已显示，也不改变 steer 为 abort；旧来源的迟到更新不重新播放，新来源仍按完整播放规则显示。

过程条目和 working 颜色使用固定的 xterm 256 palette：working 与完成 35，错误 167，警告 178，dim 241；进行中的圆点在灰阶 240–253 上呼吸。输入背景／文字跟随 Pi 主题的 `userMessageBg`／`userMessageText`；footer模型与目录取主题类型色／字符串色，RGB按SpineCodex规则降饱和至85%，indexed/default色保留原值。不另行查询终端背景。补全菜单保留自己的配色，随包深浅主题均已验证。

footer 左侧为 `模型 思考等级 · 目录`，右侧为剩余上下文；80列示例 `72% context left`，窄屏缩成 `72% left`。未知上下文省略，不用默认值代替；窄屏优先模型和完整百分比标签，再为目录分配空间，整行按显示列宽截断。其他扩展经 `ctx.ui.setStatus()` 发布的状态按 id 排序，合并为第二行：保留颜色，去掉其他控制序列，超宽截断。没有状态时不占行。终端不足 12 行时也不显示。是否显示只看终端高度，不看播放进度，否则状态行会随播放时隐时现，把输入框顶来顶去。Total/Cached/费用/速度等统计不再常驻。输入框和 footer 保持贴底：底部高度不变时，聊天折叠/展开不移动输入框；working、多行输入、补全或 widgets 增高时向上生长。聊天与底部间的弹性空白由每个已发布帧派生，无独立动画或计时器，保留 regular scrollback。

有尚未确认画出的实时条目（播放中的 Thinking 窗口或正文、等待回执的调用）时，先为其保留可寻址空间；首帧尚未写入 playback 元数据的活动来源也按同一窗口预算。遮罩期间按实际保留的聊天高度预算，避免展开切换和 widgets 将待折叠内容提前推入冻结历史。底部过高时优先保留 footer、光标附近输入和工作状态，再保留排队消息，剩余空间用于额外输入行和 widgets。仅1行终端优先光标，无法同时显示 footer。少于5列时省略额外提示符，避免压窄原生正文；Pi原生1–3列宽字布局限制仍在。初次填满屏幕可能将已有 shell 输出推进 scrollback。Termux 高度变化保留宿主实际冻结的字节，无法追回已进入历史的空白或旧输入行。

## 维护约束（两层正交架构）

插件采用「模式无关核心层 + 极薄视口物理适配层」两层正交设计：

| 模块 | 层次与职责 |
| --- | --- |
| `compact-ui2tree` | 生命周期接线、组件单次冷/热认领、解包宿主 Proxy，以及 `regular`（`TuiMainScreen`）与 `fullscreen`（`TuiAltScreen`）双模式视口适配 |
| `projection` | 模式无关语义投影：观察语义来源，划分条目与组，按顺序与节拍接纳，缓存发布块与已完结冷前缀（`coldPrefix`） |
| `format` | 条目、组汇总、结果块与 diff 的纯函数格式化 |
| `group` | 将 Pi 工具、Thinking、错误和警告规范化为过程卡片 |
| `queue` | Thinking 与实时正文的流速授予与完整字素前缀；绘制回执与条目停稳回执 |
| `motion` | 统一 25ms 时钟与 working 样式（2.7s `Resonating` 周期） |
| `snapshot` / `anchor` | 块发布、按节拍的高度运动与扫入、`regular` 模式冻结字节与宿主边界约束、冷前缀块无改名归并 |
| `output-assembly` | 按来源归属组合过程块与原生块、间距拼装 |
| `footer` / `editor` / `bottom-layout` | footer（模型行与扩展状态行）、无边框原生编辑器样式与 `regular` 模式底部几何预算 |
| `thoughts` | 已保存 Thinking 的只读浮层 |
| `colors` | 固定 xterm-256 调色板与余弦呼吸圆点 |

**只投影显示。** 不修改 transcript、消息、session history 或工具执行状态。TUI 的 session_start 启用，shutdown 恢复；RPC/JSON/print 保持原生。排队工具只在 execution start 后成为条目。不含过程项的容器保持原生；重复过程组件或无法装监听钩子时整容器回退原生。

**播放与回执。** 流速与授予见上文「流速」，25ms 时钟按实际 elapsed 推进。`regular` 模式下 `TuiMainScreen.doRender()` 返回后，核对几何、视口和实际行，再确认流动前缀或条目停稳；`fullscreen` 模式下 `TuiAltScreen.doRender()` 完成虚拟滚动视口渲染后确认已发布块的绘制回执；prepare、tick、浮层和屏外未绘制行均不是回执。后面的条目等前一个实时条目的停稳回执并休止到下一拍后才进入；`regular` 模式下目标被冻进回滚区、发布不了的条目算作已停稳，不会卡住后面。运行结果没有绘制保证，不等待结果回执。

冷历史不重播；追加保留已画前缀，非前缀改写回退到公共前缀继续。Esc 和成功提交及时跳过旧积压，保留原生 prompt/steer/abort；普通打字、取消浮层／补全或提交失败不跳过。跳过属于明确用户边界，不发明“全文已画出”的宿主回执。

**结构与冻结。** 条目的高度改变（长出、卷入、收起、`regular` 下的 Ctrl+O）由根协调器按节拍运动；`fullscreen` 模式下虚拟滚动视口无回滚区物理冻结限制，Ctrl+O 原地即时展开／收起；流动的 Thinking 与正文逐行授予，自身不再套高度运动。浮层期间保留聊天几何，关闭后恢复；物理尺寸改变按新几何重建。`regular` 模式下视口以上字节以宿主 `(previousLines, previousViewportTop)` 为唯一真值保持原样，冲突目标暂缓，冻结的条目不保证最终收成一行。

**冷前缀切片与缓存（无跨层 `relabel`）。** `regular` 模式静止发布后，在最后一个已冻结的纯原生分界前将已落定前缀缓存为 `coldPrefix`（`cold: true, cutId, firstId`），不再观察已落定前缀组件。物理重绘、尺寸或子组件前缀改变重置 `coldPrefix`；主题不改冻结区。Ctrl+O 改变条目画法时，`coldPrefix` 按新状态重新投影一次：行不变就保留原冷前缀块，变了才重置，冻结区里变了的块被暂缓，再经整帧重画显示。可寻址部分保留 source hook、children identity／splice 检查和无 hook 原生行观察。稳定输入复用准备结果和每个条目的发布块。冷来源不建立 Flow；进入冷前缀后按来源回收 Flow、索引和停稳回执，重入视为冷历史。

`coldPrefix` 块是唯一的前缀边界。`output-assembly` 只登记它的行数和 span，过程块从尾部继续追加；最终交给 Pi 的完整行数组才拼接冷前缀行。`FrameCoordinator` 通过 `coalesceColdPrefixes` 按 `cutId` / `firstId` 归并冷前缀块，无需任何跨层 `relabel` 改名可变操作。

**宿主适配。** 通过解包 Pi `InteractiveMode.ui` Proxy 获取当前底层渲染器（`TuiMainScreen` 或 `TuiAltScreen`），并以挂载 footer 和七区结构作为适配边界，不按文字或末尾行数猜身份。`regular` 模式以 `TuiMainScreen` 为根容器，`fullscreen` 模式以 `documentContainer`（挂载于 `transcriptScrollView` 内）为根容器；运行中调用 `switchTuiMode` 热切换时自动重绑 `observePaint` 与输入框样式。普通嵌套容器保持原生布局与 MouseRegion。编辑器仅在 render 中借用 padding 并在 finally 恢复，不修改输入 state、history 或 pastes。

**验证。** 模型变更按行为验收和同场景前后样张审阅，不要求新旧画面逐帧相同。npm test、全部 e2e 和性能比较分别验收；性能与基线同小时比较 oracle session80/history 各三次的每帧 renderMs（`tasks/cc_view_20261017_2330/oracle-frames.mjs`）：空闲帧在同一文档静置下比每帧耗时（`tasks/cc_view_20261017_2330/idle.mjs`，交替各 6 次取中位数），活动帧（插件里有运动、播放或计时）比场景内的总耗时（三次中位数）；任一回退超过 5% 不通过。显示模型改变后两版的空闲帧、活动帧不是同一批帧，按帧中位数比不对等（用户 2026-10-19）；显示模型改变动画时长时，固定时间窗内的总 renderMs 只记录不判（用户 2026-10-18）。long_session 记录每轮 send→DONE 与停稳时间：条目按拍逐个进入，显示时间不再等于模型时间，只记录，不与旧模型比 5%。改变归属／发布路径或升级 Pi 后复验相关场景；测试规则变化须单独列出。

## 测试

在仓库根执行 `npm test`，默认使用全局安装的 Pi，`PI_TEST_ROOT` 可指定其他 Pi 安装目录。`test/support/reference-tree.mjs` 是不带缓存和回放的参考组合（条目、组汇总），测试用它表述停稳后的形状，并拿生产的缓存管线和它对照。`test/frame-scenes.test.mjs` 用真实 Pi InteractiveMode 和 25ms 虚拟时钟跑手写场景 a–m（80x24 与 80x40；m 是两个请求，80x24 下第一个请求在第二个播放时进入回滚区），逐帧检查顺序、流动、运动（单调、等步、时长）、冻结区、突然出现和跳变；检查器、场景和驱动在 `test/support/`。`tasks/cc_view_20261017_2330/replay.mjs` 用同一检查器回放录下的 Pi 会话，不调用模型和工具；用户会话只在本机读取，不入库。正式文本 fixture 位于 `test/fixtures`；内容摘录和来源 SHA 见其 README，时间线是合成的，不执行任何工具或模型请求。

端到端测试：`npm run test:e2e`，或 `node test/e2e/run.mjs <场景>`。它在 tmux 里启动全局 Pi，通过 settings.json 的 `packages` 加载本插件，模型是 `test/e2e/scripted-provider.ts` 里的确定性脚本（Thinking、并行 Read、Bash、失败的 Bash、等待）。每个 Pi 使用独立的 `PI_CODING_AGENT_DIR`，不写用户的 Pi 配置；输出在 `temp/null/<时间>/e2e-<pid>/`。场景：

- `tree`：条目收起后的形状（Thinking 标题、组汇总、失败行）、运行中的调用、输入面板、footer、随包主题；
- `working`：模型忙时 working 提示紧贴输入面板上方，结束后消失；
- `reload_and_resume`：`/reload` 后插件继续工作，`/thoughts`，`pi -c` 恢复的会话画成同样的条目；
- `long_reload`：超过一屏的会话执行 `/reload` 后，每轮在整个终端历史里仍只出现一次；
- `session_switch`：超过一屏的会话执行 `/new` 后只显示新会话，新回复画成同样的条目；再用 `/resume` 回到原会话，原会话每轮只出现一次，新会话的内容不再出现；
- `compact`：超过一屏并已封存历史的会话执行 `/compact` 后，清屏重画保留的近期轮次与压缩摘要，早期已压缩轮次不再留在屏幕上，继续多轮对话再次跨屏封存不报错；
- `long_session`：`E2E_TURNS` 轮（默认 30）工具对话，每轮都收成同样的条目并分别记录每轮从发送到原生DONE、及必要回执齐全且模型结束/发布稳定的时间（测试观察扩展，25ms轮询并连续两次稳定，随后才发下一轮）；随后按 Ctrl+O、两次改高度，每轮仍只出现一次；
- `fullscreen`：`fullscreen` 模式（`TuiAltScreen` + `ScrollView`）下紧凑树流式播放、折叠、`Ctrl+O` 原地展开与收起、多轮对话 `PageUp`／`PageDown` 虚拟滚动，以及通过 `/settings` 动态热切换 `fullscreen -> regular` 后继续工具对话；
- `user_stack`：只读用户 settings 的本地 packages，把 ui2tree 指向当前测试 checkout，再按用户的插件组合加载一轮。每个项目先初始化独立临时树，显式设置 ST_DIR；Ctrl-D 正常退出，不发送进程信号，保留死 pane 供审阅。

显示等价判据：`tasks/ui2tree_lightweight_20261009_1543/oracle/`。它用真实 Pi InteractiveMode 和虚拟时钟，按固定时间表跑 6 个脚本场景（工具轮、没有 Thinking 的排队调用、Ctrl+O、改尺寸、浮层、跨实例 reload、长历史、Esc/steer/`/thoughts`、在原生历史上启用插件），每帧记录写到终端的字节、宿主行、视口位置和光标，并统计渲染耗时；任一运行出错或计时器残留时性能比较无效。模型变更只比较 renderMs，不要求帧字节相同。逐帧等价是旧瘦身版本的历史验收方式；显示模型变更使用行为/样张与 renderMs 门，不声称新旧帧等价。它不覆盖真实宿主的绘制合并、限频和掉帧，它的 reload 按 Pi `/reload` 的顺序执行（移除扩展 UI、强制重绘、重建聊天、以 reason `reload` 启动新模块），但不显示临时的 reload 提示框，也不经过真实的命令输入。用法见 `run.mjs` 和 `diff.mjs` 的文件头。

`test/replay` 里是较早的回放与 PTY 录制工具（`run.mjs`、`record.mjs`、`compat.mjs`）。输出写到 `--out-dir`（相对当前目录，须尚不存在）；不给时写到 `$ST_TEMP_NULL`（未设时为仓库的 `temp/null`）下当前分钟目录里的 `replay-<pid>`。

## 已知限制

- 冻结区里的冲突保留原形，不保证最终折成一行。
- 封存只减少投影工作；根上的行拼接和 Pi 的逐行 diff 仍随历史线性增长。2026-10-18 实测（合成夹具，C80）：实时 300 轮后每帧约 4ms；恢复 2000 轮历史（约 2.2 万行）时空闲帧约 14ms、动画帧约 20ms（过程段版本 11ms / 12ms，行数少 27%），动画时钟 25ms 一帧仍能跟上。证据见 st branch 2k0enrmz。
- 封存之后如果投影失败（需要装不上钩子的组件，Pi 自带组件不会），历史可能重复。
- 终端只有约 8 行高时，正在播放的 8 行正文窗口放不下，窗口头部会进入冻结区，回执无法成立，回放停住，直到窗口变高（2026-10-10 审查 R2）。
- 目标被冻进回滚区的条目按已停稳处理，屏上保留冻结时的样子；Ctrl+O 例外，见上文的整帧重画。
- 极窄宽度下汇总句和失败行从右截断。
- 其他扩展在 `input` 事件里返回 `handled` 时，插件仍按"已提交"跳过旧正文（R5）。当前用户的插件组合里只有 SpineTree 的 Pi 适配层会这样做，而且只在还没有对话时，那时没有正在播放的内容。
- Termux 真机设备、人工鼠标拖拽、内联图片、巨大动态浮层没有覆盖；`/fork` 与 `/new`、`/resume` 走同一宿主路径，没有单独的端到端测试。
- 历次验收的帧数、耗时和证据链接见 [archive/readme-history_20261009.md](archive/readme-history_20261009.md)。

## 终端预览、输入框与当前速度

工具卡片先把终端序列转为纯文本，再按行排版。只识别末尾独立的折叠编号块。二进制判断要求样本同时包含 NUL 和密集的控制字符或解码替代符，避免隐藏普通的 NUL 分隔文件列表。折叠失败行会给错误原因留出空间。配色由插件在排版后添加，原生 Pi 行和模型上下文不经过此转换。

regular 模式在排版前先计算工作状态、三行输入框、底栏和一行待发送消息所需的空间。思考窗口按剩余高度缩短，保证播放确认所依赖的行能同时进入视口。极小窗口仍优先显示光标。

底栏按单调时钟保留最近 1000 ms 的正文、思考和工具参数片段。每 125 ms 至多重算一次，整数右对齐。优先使用连续的服务端输出计数增量。结束时只有整个输出仍在窗口内才使用最终用量，随后自然过期。工具用时、首字等待和子任务不会进入分母。

没有连续计数时按每四个 UTF-8 字节约一个 token 估算，显示 ≈。
