/**
 * W8：TypeScript 语言服务的 v2 产物声明映射（安装器 / 状态入口使用）。
 *
 * v1 `definition().artifacts` 已经声明了 `server`（typescript-language-server）与
 * `typescript`（TypeScript SDK）两件产物的自动模式、安装计划与 inspect；这里把它们
 * 转成 v2 `LanguageServerArtifact`，**不依赖 resolveServer 成功或 enabled 状态**，
 * 服务器缺失时安装器仍能拿到可执行规格。
 *
 * 安装计划（`LanguageServiceInstallPlan`）→ v2 `ArtifactInstallSpec`：
 * - 包计划：顶层提升 `package` / `version` / `url` / `sha256`；`manager` / `bin` /
 *   `verification` / `sizeBytes` / `license` / `overrides` / `reason` 放 `metadata`；
 * - 归档计划：`verification` / `candidates` 放 `metadata`；
 * - 两种计划都保留完整原始计划对象 `metadata.legacyInstallPlan`（核心安装器优先按
 *   它还原，含候选函数与 overrides 等不可声明式表达的信息）。
 */
import type {
  ArtifactFact,
  ArtifactInstallSpec,
  LanguageServerArtifact,
  LanguageServerResolveContext,
} from '@zhangzhian/dsh-ide-shared/language-v2'
import type {
  LanguageServiceArtifact,
  LanguageServiceArtifactFact,
  LanguageServiceInstallPlan,
} from '../language-service/types.js'

/** v1 `LanguageServiceInstallPlan` → v2 `ArtifactInstallSpec`（保留旧计划对象供安装器执行）。 */
export function mapLanguageServiceInstallPlan(
  plan: LanguageServiceInstallPlan,
  label?: string,
): ArtifactInstallSpec {
  if (plan.kind === 'package') {
    const metadata: Record<string, unknown> = {
      manager: plan.manager,
      bin: plan.bin,
      verification: plan.verification,
      legacyInstallPlan: plan,
    }
    if (plan.sizeBytes !== undefined) metadata['sizeBytes'] = plan.sizeBytes
    if (plan.license !== undefined) metadata['license'] = plan.license
    if (plan.overrides !== undefined) metadata['overrides'] = plan.overrides
    if (plan.reason !== undefined) metadata['reason'] = plan.reason
    return {
      kind: 'package',
      ...(label === undefined ? {} : { label }),
      package: plan.package,
      version: plan.version,
      ...(plan.verification === 'root-sha256' && plan.integrity !== undefined
        ? { url: plan.integrity.url, sha256: plan.integrity.sha256 }
        : {}),
      metadata,
    }
  }
  return {
    kind: 'artifact',
    ...(label === undefined ? {} : { label }),
    metadata: {
      verification: plan.verification,
      candidates: plan.candidates,
      legacyInstallPlan: plan,
    },
  }
}

/** v1 产物事实 → v2 `ArtifactFact`（`available` → `present`；hint/source 无 v2 字段）。 */
export function mapLanguageServiceArtifactFact(fact: LanguageServiceArtifactFact): ArtifactFact {
  return {
    present: fact.available,
    ...(fact.version === undefined ? {} : { version: fact.version }),
    ...(fact.path === undefined ? {} : { path: fact.path }),
    ...(fact.reason === undefined ? {} : { reason: fact.reason }),
  }
}

/** v1 `LanguageServiceArtifact` → v2 `LanguageServerArtifact`（inspect 适配为 v2 上下文）。 */
export function mapLanguageServiceArtifact(artifact: LanguageServiceArtifact): LanguageServerArtifact {
  const auto: LanguageServerArtifact['auto'] =
    artifact.auto.kind === 'managed'
      ? { kind: 'managed', install: mapLanguageServiceInstallPlan(artifact.auto.install, artifact.label) }
      : { kind: 'discover', reason: artifact.auto.reason }
  return {
    id: artifact.id,
    role: artifact.role,
    label: artifact.label,
    auto,
    ...(artifact.requiredForStartup === undefined ? {} : { requiredForStartup: artifact.requiredForStartup }),
    inspect: async (context: LanguageServerResolveContext): Promise<ArtifactFact> => {
      try {
        return mapLanguageServiceArtifactFact(
          await artifact.inspect({ root: context.root, env: context.env }),
        )
      } catch (cause) {
        return { present: false, reason: cause instanceof Error ? cause.message : String(cause) }
      }
    },
  }
}

/** 映射宿主定义声明的全部产物；定义/产物缺失返回空数组（安装器仍可安全调用）。 */
export function languageServerArtifactsOf(
  artifacts: readonly LanguageServiceArtifact[] | undefined,
): readonly LanguageServerArtifact[] {
  return artifacts === undefined ? [] : artifacts.map((artifact) => mapLanguageServiceArtifact(artifact))
}
