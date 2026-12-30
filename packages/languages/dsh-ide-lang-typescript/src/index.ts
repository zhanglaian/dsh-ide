/**
 * **TypeScript/JavaScript 语言插件**（W7：v2-only）。
 *
 * 本包拥有 `javascript` 与 `typescript` 两个语言 id；语言身份、编辑器元数据、
 * 语言服务 / 运行 / 调试 provider 全部走 v2（`dsh-pack.json` + `registerTypeScriptV2`）。
 *
 * | 面 | 内容 | 注册面 |
 * |---|---|---|
 * | 语言 / 编辑器 / 服务 / 运行 / 调试 | v2 manifest（两个语言、编辑器贡献、language-server / run / node-debugger provider） | `devtoolsLanguagePlatform` |
 * | 运行锚点 | `.ts` 系文件 gutter ▶（`want: 'typescript'`） | `devtoolsRunAnchors` |
 * | 运行领域 | `typescript` 模板 + `typescript` 策略（tsx → ts-node → 包脚本 → tsc 编译→node） | `devtoolsRunDomain` |
 *
 * v1 语言 / 调试 / 语言服务设置注册面已全部删除；shared v1 类型在包内本地化
 * （`contracts.ts` / `language-service/types.ts`）。
 */
import type { Context } from '@deepseek-ai/cordis'
import type { RunAnchorRegistry } from '@zhangzhian/dsh-ide-shared/run-anchor'
import {
  JAVASCRIPT_EXTENSIONS,
  JAVASCRIPT_LANGUAGE_ID,
  TYPESCRIPT_EXTENSIONS,
  TYPESCRIPT_LANGUAGE_ID,
} from './capabilities.js'
import { configOf, Config, type TypeScriptConfig } from './config.js'
import type { RunDomainRegistry } from './contracts.js'
import { nodeProbeFs } from './language-service/definition.js'
import { homeDir } from './language-service/locate-shared.js'
import type { ProbeFs } from './project/model.js'
import {
  createTypeScriptRunAnchor,
  createTypeScriptRunDomain,
  isTypeScriptSourceFile,
  materializeTypeScriptAnchor,
  resolveTypeScriptArgv,
  TYPESCRIPT_ANCHOR_WANT,
  TYPESCRIPT_RUN_CONTRIBUTOR_ID,
  TYPESCRIPT_RUN_TYPE_ID,
  TYPESCRIPT_SOURCE_EXTENSIONS,
  TYPESCRIPT_VIA_ID,
  typeScriptInstallArgv,
  type CompileIo,
  type TypeScriptRunDeps,
} from './run.js'
import type { TypeScriptSubprocess } from './subprocess.js'
import { registerTypeScriptV2, type LanguagePlatformLike } from './v2/index.js'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** 运行锚点注册面（gutter ▶ provider；ADR-0024 第 8 条）。 */
    devtoolsRunAnchors: RunAnchorRegistry
    /** runs 的领域注册面（runTypes / vias / devLoops；`register` 返回注销闭包）。 */
    devtoolsRunDomain: RunDomainRegistry
  }
}

/** Cordis 插件名（= 包名）。 */
export const name = 'dsh-ide-lang-typescript'

/**
 * 静态依赖：运行锚点与运行领域注册面都由 runs 提供。
 *
 * 没装 runs 时插件等待（不报错）；装有 runs 时这些服务在同一版本内必然存在。
 */
export const inject = ['devtoolsRunAnchors', 'devtoolsRunDomain']

export { Config }
export type { TypeScriptConfig }
export {
  JAVASCRIPT_EXTENSIONS,
  JAVASCRIPT_LANGUAGE_ID,
  TYPESCRIPT_EXTENSIONS,
  TYPESCRIPT_LANGUAGE_ID,
}
export { TypeScriptLanguageServiceHost } from './language-service/definition.js'
export type { TypeScriptLanguageServiceHostOptions } from './language-service/definition.js'
export type { LanguageServiceSettingsPort } from './language-service/ports.js'
export {
  TYPESCRIPT_INSTALL_PLAN,
  TYPESCRIPT_RUNTIME_ID,
  TYPESCRIPT_RUNTIME_INSTALL_PLAN,
  TYPESCRIPT_RUNTIME_PIN,
  TYPESCRIPT_SERVICE_ID,
  TYPESCRIPT_STATUS_LABEL_KEY,
  locateConfiguredTypeScriptSdk,
  locateManagedServer,
  locateManualServer,
  locateTypeScriptSdk,
  managedTypeScriptSdkRootOf,
  projectConfigFactsOf,
  typeScriptSdkOfConfiguredPath,
} from './language-service/locate.js'
// ── 票 07：项目模型 / 运行 ──
export {
  inspectTypeScriptProject,
  locateProjectTypeScript,
  tscScriptOf,
  type ProjectTypeScriptLocation,
  type TypeScriptProjectFacts,
} from './project/inspect.js'
export {
  parseJsonc,
  projectFactsOf,
  projectForFile,
  readTsconfigModel,
  stripJsonc,
  type JsoncResult,
  type ProjectConfigFacts,
  type TsconfigCompilerOptions,
  type TsconfigProblem,
  type TsconfigProjectModel,
  type TsconfigReference,
} from './project/model.js'
export {
  detectPackageManager,
  detectProjectRunners,
  packageManagerFromField,
  packageManagerInstallDevArgv,
  packageManagerRunArgv,
  scriptForFileOf,
  scriptMentionsFile,
  type PackageManager,
  type ProjectRunners,
  type ProjectScript,
} from './project/runners.js'
export {
  createTypeScriptRunAnchor,
  createTypeScriptRunDomain,
  isTypeScriptSourceFile,
  materializeTypeScriptAnchor,
  resolveTypeScriptArgv,
  TYPESCRIPT_ANCHOR_WANT,
  TYPESCRIPT_RUN_CONTRIBUTOR_ID,
  TYPESCRIPT_RUN_TYPE_ID,
  TYPESCRIPT_SOURCE_EXTENSIONS,
  TYPESCRIPT_VIA_ID,
  typeScriptInstallArgv,
  type CompileIo,
  type TypeScriptRunDeps,
} from './run.js'
export { runTypeScriptCommand, type TypeScriptSubprocess } from './subprocess.js'
// ── W5：v2 manifest / provider（v1 注册保持不动）──
export {
  TYPESCRIPT_PACK_ID,
  TYPESCRIPT_V2_MANIFEST,
  createTypeScriptLanguageServerProvider,
  createTypeScriptRunProvider,
  registerTypeScriptV2,
} from './v2/index.js'
export type {
  LanguagePlatformLike,
  RegisterTypeScriptV2Options,
  TypeScriptV2Registration,
} from './v2/index.js'

/** 本包运行/检查共用的 Node fs 探测面（只建一次）。 */
let probeFsValue: ProbeFs | undefined

/** 取本包的 Node fs 探测面。 */
function probeFs(): ProbeFs {
  probeFsValue ??= nodeProbeFs()
  return probeFsValue
}

/** 当前平台（运行/诊断/安装都显式传平台，不读两次进程状态）。 */
function platformOf(): string {
  return process.platform
}

/** 用户主目录（全局安装根）。 */
function homeOf(): string {
  return homeDir()
}

export function apply(ctx: Context, rawConfig?: TypeScriptConfig): void {
  void configOf(rawConfig)
  /*
   * 运行依赖的设置端口仍按内置默认值工作（v1 服务设置已删除）；语言服务宿主由
   * `registerTypeScriptV2` 按 v2 平台的 `settingsOf` 适配（W8）。
   */
  const settings = () => undefined
  const subprocess = (): TypeScriptSubprocess | undefined =>
    ctx.get('subprocess') as unknown as TypeScriptSubprocess | undefined
  const compileIo: CompileIo = {
    makeTempDir: async () => {
      const { mkdtemp } = await import('node:fs/promises')
      const { tmpdir } = await import('node:os')
      const { join } = await import('node:path')
      return mkdtemp(join(tmpdir(), 'dsh-ts-run-'))
    },
    fileExists: async (path) => {
      const { access } = await import('node:fs/promises')
      try {
        await access(path)
        return true
      } catch {
        return false
      }
    },
  }
  const runDeps: TypeScriptRunDeps = {
    fs: probeFs,
    platform: platformOf,
    subprocess,
    settings,
    home: homeOf,
    io: compileIo,
  }
  /*
   * 运行锚点：独立注册面（ADR-0024 第 8 条）；`want: 'typescript'` 逐字不变。
   */
  ctx.effect(
    () => ctx.devtoolsRunAnchors.register(createTypeScriptRunAnchor(runDeps)),
    'dsh-devtools-lang-typescript: gutter anchors',
  )

  /*
   * 运行领域注册：`typescript` 模板 + `typescript` 策略（tsx → ts-node → 包脚本 →
   * tsc 编译→node）。v1 contributor / preparations 已删除，v2 RunProvider.prepare
   * 承担准备步骤（本包无准备步骤）。
   */
  ctx.effect(
    () => ctx.devtoolsRunDomain.register(createTypeScriptRunDomain(runDeps)),
    'dsh-devtools-lang-typescript: run domain',
  )
  /*
   * v2（W5 / W7）：v2 平台内核存在时注册 manifest + 两个语言 + language-server /
   * run / node-debugger provider；平台缺席时安静跳过（锚点与运行领域注册仍生效）。
   * 注入作用域随平台服务生命周期回收（卸载时 manifest / provider 一并注销）。
   * 语言服务宿主由注册函数按平台 `settingsOf` 建默认宿主（W8：根感知 artifact 适配）。
   */
  if (typeof ctx.inject === 'function') {
    ctx.inject(['devtoolsLanguagePlatform'], (scope) => {
      const platform = scope.get('devtoolsLanguagePlatform') as unknown as LanguagePlatformLike | undefined
      if (platform === undefined) return
      scope.effect(
        () => {
          const registration = registerTypeScriptV2(platform, { runDeps })
          return () => registration.dispose()
        },
        'dsh-devtools-lang-typescript: v2 providers',
      )
    })
  }
}
