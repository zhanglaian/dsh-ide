# 图标与弹窗只走平台 UI 基础件

2026-11-17 决定：界面图标一律使用 `dsh-client-ui-primitives` 的图标组件（Fluent 线性图标，Regular 1px / Medium 1.3px，16 网格，`currentColor`，`{size, className}` 直出）与 `FileTypeIcon`；工具窗/页签的图标契约从「渲染函数」改成「图标组件」，贡献方不再自绘。弹窗一律用平台的 `Modal`（portal 到 `document.body`、框架级遮罩、Esc/Tab/焦点归还），不再在 `shell.overlay` 里自己画 fixed 遮罩。平台没有的字形（Maven、调试、服务、输出、Java 类型标记）按同一网格与描边自绘，并导出同样的 props。

## Considered Options

- **继续自绘**：现状是六套 SVG、12/16/24 网格、描边 1~2、尺寸写死，`✓ ✕ 🔍 🤖` 当图标使，观感不统一且每加一个面板就多一套。
- **引入第三方图标库（lucide/codicon/iconify）**：与平台图标风格混用更乱，还多一份依赖与许可证；平台这套已经覆盖 380 个常用字形。
- **平台 primitives（采纳）**：已作为种子模块与 peer 依赖存在，零新增包体；文件类型图标与设计令牌天然一致。

## Consequences

- 工具窗 pane 契约变更会波及 workbench、runs、git、lang-java 四个包，需要同步改并把 SSR/bundle 断言补上。
- 跨 bundle 不能 import 组件：自绘字形必须留在各自包的 icons 模块里，通过服务面/契约传递组件而不是路径。
- 弹窗改用 `Modal` 后，`shell.overlay` 只作为打开入口；自绘遮罩与手写焦点陷阱删除。
- 加一条根不变量测试：原生 `<svg>` 只允许出现在图标模块、描边只允许平台权重、控件里禁止 emoji 字形。
