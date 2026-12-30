/**
 * 终端输出里的端口识别 + 上报（客户端半身；契约 §4 `terminal-output`）。
 *
 * ## 扫描点天然存在
 *
 * 本插件接管了 `terminal` 页签的渲染，**每一帧输出都是我们自己写进 xterm 的**
 * （`terminal/body.tsx` 的 `paintFrame`），所以在这里加一次纯字符串扫描不引入
 * 任何额外 I/O。扫到候选 → 防抖 1s → `POST /__dsh_remote/ports/report`，
 * **host 侧还会做 TCP 验证**，所以这里宁可多报一点点也不能漏。
 *
 * ## 为什么实现放在 `src/` 根而不是 `src/client/`
 *
 * 与 `src/links.ts` 同一个理由：纯字符串逻辑放进 host 编译（`lib/`），
 * `node --test` 才能把"折行、ANSI 转义、误报"这些只有真终端才暴露的边界钉死；
 * 客户端分块再 import 同一份代码（tsdown 会内联进去）。`src/port-scan.ts`
 * 只是给测试用的转出口，真正的实现在 `src/client/port-scan.ts`。
 */
export {
  createCommandLineTracker,
  createPortReporter,
  scanCommandLinePorts,
  scanPorts,
  stripAnsi,
  COMMAND_LINE_MAX_CHARS,
  FRAME_SCAN_LIMIT,
  MAX_CANDIDATES_PER_FRAME,
  REPORT_DEBOUNCE_MS,
  REPORT_MAX_PER_SECOND,
} from './client/port-scan.js'
export type {
  CommandLineTracker,
  PortCandidate,
  PortCandidateSource,
  PortReporter,
  PortReporterOptions,
  PortScanTarget,
} from './client/port-scan.js'
