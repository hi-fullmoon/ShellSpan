# ShellSpan Agent Guide

本文件适用于整个仓库，子目录中的 `AGENTS.md` 可覆盖对应范围。

修改前检查 `git status --short`，不要覆盖、还原或格式化与任务无关的改动。工具版本以 `package.json`、`pnpm-lock.yaml` 和 `src-tauri/Cargo.toml` 为准。

## 目录职责

- `src/components/`：React UI；共享基础组件位于 `src/components/ui/`。
- `src/hooks/`、`src/stores/`：React hooks 与 Zustand 状态。
- `src/lib/`：领域逻辑和 IPC 适配；新增模块前阅读 `src/lib/README.md`。
- `src-tauri/src/`：Tauri 后端、SSH/SFTP、Agent 与 LLM runtime。
- `protocol/`：Agent 和 LLM 协议说明；协议行为变化时同步更新。

不要手工修改 `node_modules/`、`dist/`、`src-tauri/target/` 或 `src-tauri/gen/`。`src-tauri/vendor/portable-pty/` 是项目维护的补丁依赖，只有任务明确涉及该依赖时才修改。

根目录 `artifacts/tests/` 只存放测试与验收产物，包括日志、截图、报告、隔离快照和验收专用安装包。前端构建使用 `dist/`，Rust 构建与 Tauri 打包使用 `src-tauri/target/`。原生终端构建和打包资源放入 `src-tauri/target/native-input/`，依赖重建输出放入 `src-tauri/target/dependencies/`，正式发布的暂存文件、配置和输出放入 `src-tauri/target/releases/`。必须入库的测试采样和发布说明仍保留在源码目录。
测试和验收入口调用原生资源构建脚本时，通过 `SHELLSPAN_NATIVE_BUILD_ROOT=artifacts/tests` 显式指定验收目录。原生输入的产物按用途写入 `artifacts/tests/native-input/`。

## 常用命令

```bash
pnpm test
pnpm build
pnpm review:frontend
cargo test --manifest-path src-tauri/Cargo.toml
cargo fmt --manifest-path src-tauri/Cargo.toml -- --check
pnpm check:rust:includes
pnpm check:ai-styles
pnpm check:ui-conventions
pnpm check:llm:catalog
```

先运行相关测试，再按影响范围扩大验证。

## 实现约定

### TypeScript 与 React

- 保持 TypeScript strict，不引入 `any`；使用 `@/` 别名和明确的领域类型。
- 领域逻辑放入对应目录，不创建根级 barrel；优先复用现有 UI 组件和设计 token。
- 用户可见文案必须通过 i18n；同时更新 `src/locales/zh-CN.ts` 与 `src/locales/en-US.ts`，并保持键集合一致。
- 测试放在离被测代码最近的 `__tests__/` 中，断言可观察行为。

### UI、布局与反馈

- **同级面扫描与变更克制（防漂移）**：修复样式、尺寸、对齐、截断、图标、分割线、滚动条、弹窗防误触或文案一致性问题时，动手前先用 `rg` 扫描同目录与同构兄弟面（顶栏/侧栏/`Cmd+K`、Workbench/Terminal/Focus、兄弟弹框），避免修一处漏一片。仅要求优化交互或布局时，不擅自新增步骤条、状态圆点、顶部主栏按钮、1px 内外描边、分组副标题或装饰卡片（低频入口收入既有 `...` 菜单）；样式审查时不得静默收窄既有 hover 作用域、过渡行为或确认链路。
- 所有 Modal 弹框（包括部署中心）必须沿用系统共享 Dialog / AlertDialog 的视觉规范。弹框容器默认使用浮层表面底色 `bg-app-surface`（浅色纯白、暗色浮层表面），不得回退到窗口画布底色 `bg-background`（仅大型分组卡片型设置壳为承载内部 `bg-card` 卡片例外；引入或更新 shadcn 弹框模板时同步替换 `bg-background` 为 `bg-app-surface`）。头部与底部操作区默认均不添加横贯分隔线（不通过 Header 的 `border-b`、Footer 的 `border-t`、正文末尾的 `border-b` 或额外 `Separator` 实现分隔）；正文与操作区使用间距区分，相邻槽位通过 `:has(+ ...)` 或父级 `gap` 控制为单份间距（以输入框结尾的容器保留 ≥4px 内边距防裁切 3px 聚焦环）。弹框内嵌提示块统一使用 `Alert surface="soft" size="sm"` 且不重复头部图标。固定底部操作区保留 `shrink-0` 和正文独立滚动结构；阻塞决策、表单编辑、`showCloseButton={false}` 或异步 `busy` 态弹框必须传 `disablePointerDismissal`；嵌套弹框保持 `bg-clip-padding` 与 `Backdrop forceRender`；首焦控件带 `Tooltip` 的只读弹框显式指定 `initialFocus`。
- 优先使用 `src/components/ui/` 中已有的 shadcn 组件、尺寸和变体，不为单个页面硬编码颜色、边框、圆角或控件高度。工作台紧凑卡片优先使用 `size="sm"`、`radius="compact"`；需要清晰边界时使用 `variant="outline"`。严格遵循控件语义：多项开关用 `Checkbox`（不用实心主按钮或分段 `Toggle` 冒充）；分段切换用 `ToggleGroup variant="surface" spacing={0.5}`；空选项保留 `<Select disabled>`（不用虚线 `<div>`）；空态用居中 `border-dashed bg-muted/30`（不用 `<Alert>`）；浅色告警容器内操作用着色 `soft`/`ghost`（不用白底 `outline`）；破坏性触发器与确认弹框语义同色（禁止外红内橙）。微调已有表面明度时沿原色系 `color-mix`，不替换异色相 token；`bg-card` 悬浮态基于 `var(--card)` 不透明混色，避免半透明透出更深底色。
- 弹框、工具栏、卡片与工作台操作区中的常规操作按钮（含 `DialogFooter`、`AlertDialogFooter` 的取消/确认按钮）必须显式传入 `size="sm"`（`h-8`、`text-xs`），避免漏传 `size` 回退到 `Button` 默认大号尺寸（`h-9`、`text-sm`）；仅明确需要强调的主入口/落地页主操作或整行列表项按钮（使用 `h-auto` / 明确高度）例外。`h-8`/`h-9` 紧凑工具栏及页签栏图标按钮统一用 `size="icon-xs"`（24px，保留 ≥4px 上下留白并匹配 `h-6` 面包屑）；紧凑菜单项显式传 `size="sm"` 并默认使用 `<DropdownMenuSeparator inset />`；单行提示条显式传 `Alert size="sm"` 且内嵌操作不撑高 `30px` 行高。禁止在共享 `Button size="xs"|"sm"` 上二次覆写私有 height/padding。
- 带文字的按钮默认不添加装饰性图标，直接以简洁明确的文字表达操作（避免弹框、提示条或操作栏中图标过多及同排按钮风格不统一）。仅在纯图标按钮（须配合 `aria-label` 和 Tooltip）、提交/加载态 `Spinner`、下拉触发箭头，或用户明确要求添加图标时使用图标。同一菜单分组内图标全有或全无（禁止 `CopyMenuItem` 与无图标项混排，禁止用 `inset` 冒充图标槽）；非 AI 功能禁止使用 `SparklesIcon`，极简桌面 chrome 避免卡通 `BotIcon`；严禁凭空手写伪造品牌 SVG，调用品牌图标须显式统一尺寸类并核对 `getBBox()` 光学占比；软色图标按钮（`text-app-text-soft`）配合 `variant="ghost"` 时显式加 `hover:text-app-text-soft` 防悬浮变纯黑。
- 工作台中同级 Card 的横向和纵向间距统一使用 `gap-3`（12px）；Card 内部字段、按钮或指标可按组件语义使用更小或更大的间距，但不得用内部间距替代卡片容器间距。相邻水平栏（顶栏/侧栏标题、SFTP 标题栏/路径栏）保持同高、同边框粗细、同左右内边距；平铺 1px 分栏内不混入悬浮圆角卡片；2 列 `SettingRow` 仅用于单行值或紧凑控件，不塞入变长列表。
- 同行图标与其对应文字的间距统一为 4px，适用于按钮、菜单、标签、提示条、Toast、状态行和文件列表等。优先使用 `gap-1`，网格布局使用 `gap-x-1`；各尺寸和变体保持一致，清理图标自带的横向 margin，避免与 gap 叠加。无边框 `14px` 图标行需扣除透明热区计算光学间距（优先 `size-6` + `gap-1`）。优先在共享组件中统一，并检查调用处的间距覆盖；修改后使用实际渲染检查宽、窄容器表现。
- 同一操作行中的 Input、Select 和 Button 必须视觉等高。不要假设不同组件的同名 `size` 天然一致；检查共享组件定义和实际渲染尺寸（本仓库 `Input` 默认 `h-9`、`InputGroup`/`ComboboxInput`/`Button size="sm"` 为 `h-8`，紧凑弹框/工具栏操作行优先用 `InputGroup` 内嵌 `InputGroupButton size="icon-xs"` 或统一 `h-8`，并保留 ≥4px 外侧余量防裁切 3px 聚焦环）。若差异属于全局设计系统问题，修正共享 primitive 并增加组件测试。
- 工作台页面顶部统一使用 `WorkbenchPageHeader` 的默认内边距和高度结构，不做页面级 padding 覆盖。窄容器中的 Header 操作区应尽量保持单行；搜索框需使用 `min-w-0 flex-1` 允许收缩，并在宽容器断点恢复固定宽度，避免页面切换时因按钮换行产生高度跳动。
- Select 的 `value` 只用于状态与提交，用户界面必须显示可读 label，不能直接暴露数据库 ID、内部枚举或 `all`、`none` 等原始值。Base UI Select 应向根组件传入同源的 `{ value, label }` `items` 映射，触发器和选项列表共用该映射；所有 label 遵循 i18n。主机/资源列表等可能较多的下拉选择优先复用共享 `Combobox`（显式传 `filter` 与 `isItemEqualToValue`，支持按别名/IP/用户名等字段搜索，禁止用普通 `Select` 承担检索）。
- 长弹框必须形成完整的高度收缩链：`DialogContent` 使用明确或有上限的视口内高度，固定 Header/Footer 使用 `shrink-0`，中间容器使用 `min-h-0 flex-1`，仅正文 `ScrollArea` 滚动。只设置 `max-height` 不足以保证 flex/grid 子项收缩，也不得让操作栏滚出视口。含异步加载、目录树展开或错误态切换的弹框（如远程目录选择器）应使用固定视口内高度（如 `h-[min(560px,84vh)]`），并将加载/空态/错误态原地居中置于滚动容器内，禁止操作或报错时突然撑高/抖动外框。
- 滚动条应属于全宽滚动层并保持可见；内容内边距放在滚动层内部，不用负边距把滚动条推入 `overflow-hidden` 裁剪区。共享垂直滚动条轨道宽 `w-2.5`（10px，滑块 6px），避让滚动条须按容器密度分档使用 `group-data-[has-overflow-y]/scroll-area:*`（或 `[data-has-overflow-y]`）：紧凑树/弹框列表（`px-1.5`/`p-1.5`）用 `pr-3`（12px，与滑块留 2px 呼吸缝），宽边距侧栏/Diff（`px-2` 及以上）用 `pr-4`（16px）；禁止在紧凑列表机械套用 `pr-4` 导致高亮条右侧留白过宽，禁止静态写死 `pr-3`/`pr-4`、叠加双重右侧 padding 或用原生 `overflow-auto` 抢占单侧宽度；同一容器纵横两轴不得混用 `ScrollArea` 与原生滚动条；主文档/长列表滚轴使用 `size="default"`（长文件保证 ≥36px 滑块），禁止用 `size="thin"`。
- 主从双栏和工作台面板必须从页面容器到 grid、Card、ScrollArea 连续设置 `min-h-0`/`flex-1`。工作台可能被 AI 面板动态压窄，布局断点必须基于 `WorkbenchPage` 的 container query（`@min-*`），不能仅使用视口级 `sm`/`lg`；键值卡片用整卡命名 `@container` 切换排版，禁止逐行 `flex-wrap`。禁止对内容收缩型 Flex 父级（如 `ml-auto flex`）内的子项设百分比 `max-w-[N%]`；图标按钮挂载的 `DropdownMenuContent` 必须覆写宽度（如 `w-max min-w-44`）避免被锁死在 `128px` 折行；单行文案不做 JS 硬截断，交给 CSS `min-w-0 flex-1 truncate`；面包屑保护末尾文件名（`shrink-0` 或复用 `PathBreadcrumb`）；多行预览用 `line-clamp-*` 不用定高 `overflow-hidden`。
- Card 的主要操作优先放入标题右侧的 `CardAction`。仅当操作语义确实属于底部确认区时使用 `CardFooter`；无状态、无结果的空 `CardContent` 不应产生大块留白。次要且低频的信息（如历史记录）若持续挤占主流程空间，优先放入 Dialog/Drawer。
- 一次性成功或失败使用 Toast，并在展示后清理错误状态、防止 Strict Mode 或重复渲染造成重复通知；需要持续查看或阻塞流程的状态保留在对应上下文的 Alert；确认操作使用 Dialog；不重复用 Toast 和 Alert 呈现同一错误。坚持反馈诚实：禁止引导用户点击已禁用按钮或为同一阻塞原因叠放两条矛盾横幅；`executed === false` 的工具拒绝态禁止画合成 Diff 与变更行数；带跳转箭头（`↗`）的操作必须幂等聚焦已有目标；刷新图标仅手动触发时旋转且 `finally` 复位；有效目录输错路径保留原列表并 Toast 报错；后端错误码与工具结果须经类型化 i18n 与完整工具注册表结构化投影。
- 左对齐的正文说明、弹框描述（`DialogDescription` / `AlertDialogDescription`）与提示条（`AlertDescription`）必须使用自然换行，不得使用 `text-balance`、`text-pretty` 或 `text-wrap: balance/pretty`（WebKit 在中英混排下会整段缩宽）；正文长路径换行优先 `wrap-anywhere` 而非 `break-all`。引入或更新 shadcn 组件模板时同步清理。
- 禁止使用原生 HTML `title` 属性实现悬浮提示（包括按钮、截断文本、路径和图标等）；需要悬浮提示时统一使用共享 `Tooltip` 组件，无障碍名称使用 `aria-label`。
- **CSS 层叠、Portal 作用域与 `data-slot` 保护**：组件自定义 CSS 中涉及 `display` 的选择器放进 `@layer components`（或加 `:not(.hidden)`），避免压过 Tailwind `.hidden`；禁止在 `InputGroup`、`Input`、`Textarea`、`Checkbox`、`Switch`、`ScrollArea` 等共享原语上覆写 `data-slot`（用自定义 `data-*` 属性替代）；组合 `TooltipTrigger` 与 `PopoverTrigger` 时子元素放外层 `<TooltipTrigger>` 且不与 `openOnHover` `Popover` 叠套；状态选择器修改输入框边框/背景须加 `:not(:focus-within)`，无边框 `<Input className="border-0">` 显式处理聚焦态；`CollapsibleContent` 直接子元素只用 padding 不用 `my-*`；脱离 `.ai-panel-shell` 的 Portal/侧栏复用 `.ai-*` 前确认变量作用域，承载可读文本/代码/Diff 的弹框与浮层显式启用 `.ai-selectable-content`（或 `select-text`）。
- **WebKit、xterm.js、React 19 与防闪烁**：`display: none` 保活滚动容器须缓存并在 `ResizeObserver` 恢复 `scrollTop`，切页 `pointerdown` 同步关闭其内 `Popover`；双击转 `autoFocus + select()` 拦截后续 `e.detail >= 3` 三击；键盘导航列表的 `onMouseMove` 校验 `(clientX, clientY)` 变化且项用单一 `activeIndex` 高亮；xterm 备用屏内边距放 `.terminal.xterm` 内、所有主题显式声明达标 `cursorAccent` 与可读 ANSI 7、禁止在 `display: none` 下调用 `terminal.open()`。禁止把易变子项 `id` 作为 `key` 挂在含持久文件树/侧栏的父容器上；活跃/非活跃 Tab 保持相同 `font-weight`；`useVirtualizer` 配合动态测量时传 `useFlushSync: false` 并在 `useEffect` 调 `measure()`；重置状态的 `useEffect` 仅依赖身份键。快本地 IPC 按钮延迟 `150ms` 切加载态并保持稳定宽度（`StableBusyLabel`，Grid 叠加用 `place-items-center` + `flex`）；带退场动画的弹框解耦 `open` 与内容快照，静态 `opacity-*` 不与透明度 `@keyframes` 同节点；侧栏折展锁内部宽度、切会话跳过渡；预览切换保留旧内容淡化 + 内联 `Spinner`；根挂载门控检查已初始化而非目标值相等；异步确认加 `pending` 防连点；条件 `return null` 的受控 `Popover` 归零前重置 `open`。
- UI 修复必须增加就近回归测试，至少覆盖可读 label、控件尺寸、滚动/高度结构、CardAction 位置、Toast 去重或响应式结构中的相关项；布局、滚动、弹框与浮层改动须基于生产态完整包裹容器（真实 Portal / 外层壳类），在宽/窄容器与无滚动/溢出双态下做实际渲染验收。

### Tauri 与 Rust

- 前端调用后端时优先经过 `src/lib/ipc/tauri.ts` 的类型化适配层，不在组件中散布新的裸 `invoke`/事件处理。
- 新增或修改 Tauri command 时，同步检查 Rust command、`src-tauri/src/lib.rs` 注册、TypeScript 类型/适配器以及相关测试。
- SSH、SFTP、文件系统和网络阻塞操作不得阻塞 Tauri 主线程；沿用现有任务、取消令牌和事件模式。

### 日志与测试输出

- 提交前删除临时调试输出、变量或对象转储、逐帧或逐条进度输出，以及重复的成功提示。仅用于开发时观察尺寸、状态或执行路径的日志属于非必要日志，不应保留在业务代码或测试脚本中。
- 保留有明确排障或审计用途的错误、警告与关键操作日志，沿用所在模块已有的日志设施、级别和脱敏方式。同一错误避免在多个调用层重复记录，不得为了通过提交检查删除必要日志。
- 测试以断言和退出码表达结果，优先使用测试框架的报告。独立验证脚本可以保留必要的最终摘要、失败诊断和长时间运行的进度提示；不要为每个断言、窗口尺寸或循环步骤输出成功日志。诊断信息优先放入断言消息，详细过程仅在显式启用调试或详细输出时记录。
- 不得仅为规避检查将非必要日志改写为其他输出 API，或添加无效的 lint 忽略注释。检查误报时应核实日志用途和钩子的实际规则；跳过检查不作为日常提交方式。

### 安全与敏感数据

- 密码、私钥、API key 和 token 必须走系统钥匙串或 credential reference，不能写入日志、快照、源码或普通配置。
- 所有来自 UI、远端主机、文件路径和模型工具调用的输入都视为不可信；在 Tauri 边界完成校验和规范化。
- 涉及命令执行、文件删除、覆盖、上传/下载、审批或 Agent 权限的改动，要保留取消、确认、审计与脱敏语义。
- 删除本地文件应沿用项目的回收站实现；不要改成不可恢复的直接删除。

## 完成标准

- 新行为有测试；缺陷修复优先增加回归测试。
- 相关测试通过；跨前后端改动同时验证 TypeScript 构建和 Rust 测试。
- UI 改动检查双语文案、键盘与焦点、空态、加载态和错误态。
- 除非用户明确要求，否则不要创建 commit、tag 或推送。

提交信息使用英文 Conventional Commits。统一使用 `pnpm release:prepare` 准备版本文件和待审核说明，不创建 commit 或 tag；仅在用户明确要求准备发布时运行。不要使用包管理器内置的 `pnpm version` 或 `npm version`，`preversion` 会在其修改版本之前拒绝执行。审核后执行 `pnpm changelog` 同步当前版本说明、`pnpm release:check` 校验。发布细节见 `docs/releasing.md`。

发布先验证代码，后分配版本。将最终代码提交推送到 main 后，用 `pnpm release:validate` 手动请求完整 Quality Gate，验证通过后再准备版本。准备后仅允许版本字段、当前说明、元数据与 changelog 变化。未公开失败版本需要修复时保留版本号，通过检查后用 `pnpm release:prepare --reuse-unpublished` 重新审核说明，再通过 Recover Unpublished Release 工作流受控恢复标签；禁止直接强推。已公开版本（含预发布）永远不可覆盖或移动。
