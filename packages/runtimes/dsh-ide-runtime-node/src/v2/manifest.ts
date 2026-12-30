/**
 * Node 运行时包的 v2 manifest 声明（W5）。
 *
 * `dsh-pack.json` 是声明式事实来源；这里的 `NODE_V2_MANIFEST` 是同一份内容的
 * TypeScript 常量（注册函数直接使用；单测断言两者逐字一致）。不声明语言/编辑器：
 * `runtime-node` 没有语言身份（ADR-0024 第 4 条），run/toolchain 是 workspace/global
 * 级角色 provider。
 *
 * 调试适配器暂不迁移：v1 的 Node CDP 后端是 `createBackend`（同进程后端），而 v2
 * `DebugAdapterProvider` 只有外部 DAP 的 `resolveAdapter`，契约没有同进程后端钩子。
 */
import type { DshPackManifest, ProviderDescriptor } from '@zhangzhian/dsh-ide-shared/language-v2'
import { manifestProviderDescriptor } from '@zhangzhian/dsh-ide-shared/language-v2'

/** 包 id（canonical provider id 前缀：`node#<local>`）。 */
export const NODE_PACK_ID = 'node'

/** v2 manifest（与包根 `dsh-pack.json` 逐字一致）。 */
export const NODE_V2_MANIFEST: DshPackManifest = {
  schemaVersion: 1,
  minPlatformVersion: '2.0.0',
  id: NODE_PACK_ID,
  name: 'Node.js runtime',
  providers: [
    {
      id: 'run',
      name: 'Node.js run',
      role: 'run',
      scope: 'workspace',
      capabilities: ['templates', 'resolveArgv'],
    },
    {
      id: 'toolchain',
      name: 'Node.js toolchain',
      role: 'toolchain',
      scope: 'global',
      capabilities: ['resolve', 'inspect'],
    },
  ],
  permissions: ['project.read', 'process.exec'],
}

/**
 * 按 manifest 声明构造 provider 描述符（运行时注册与 manifest 同源，避免漂移）。
 *
 * @param localId - manifest 里的包内 provider id。
 * @returns canonical 描述符（`node#<localId>`）。
 * @throws manifest 未声明该 provider 时抛（接线错误）。
 */
export function nodeProviderDescriptor(localId: 'run' | 'toolchain'): ProviderDescriptor {
  const provider = (NODE_V2_MANIFEST.providers ?? []).find((item) => item.id === localId)
  if (provider === undefined) throw new Error(`node manifest has no provider "${localId}"`)
  return manifestProviderDescriptor(NODE_V2_MANIFEST, provider)
}
