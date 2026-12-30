/**
 * 运行目标发现（detect）的类型 —— **实现搬到 `@zhangzhian/dsh-ide-shared/launch` 了**。
 *
 * 原因（票 12）：Java 检测搬进 `dsh-ide-lang-java`，语言插件要产出
 * `LaunchCandidate`，核心要消费它；两个包只能共享同一份定义。
 *
 * 这里只 re-export，保持本包内部与客户端的旧 import 路径不变。
 */
export type {
  DetectContext,
  DetectContribution,
  DetectOptions,
  LaunchCandidate,
  LaunchKind,
  LaunchScanResult,
  PortHint,
  PortHintKind,
} from '@zhangzhian/dsh-ide-shared/launch'
