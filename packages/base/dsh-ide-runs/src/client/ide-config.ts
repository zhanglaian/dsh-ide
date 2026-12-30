/**
 * 本包在「IDE 配置」里的**两个节**：`runs.jdtls`（Java 域，域内 order 50）与
 * `runs.general`（「运行」域，域内 order 10）。
 *
 * ## 为什么拆成两个节
 *
 * 旧版是单个 `runs` 组：JDTLS（Java 专属）和通用只读运行配置混在同一页。
 * 按 spec「语言专属的配置归语言域、通用配置归工具域」拆开：
 *
 * | 节 | 域 | 内容 |
 * | --- | --- | --- |
 * | `runs.jdtls` | Java（order 10） | JDTLS 启用 / 路径 / 堆 / URL / SHA / 安装 / 状态 |
 * | `runs.general` | 运行（order 60） | 通用只读运行配置（并发、日志、轮询…） |
 *
 * 旧 `runs` 组在同一轮删除 —— 留着就是同一项两个可改入口（迁移与退场）。
 * 两个节的 id 同时也是 `ide.config.panel` 里面板的 id。
 *
 * ## 为什么节里没有行
 *
 * 两个面板都自带整块界面（只读表 / JDTLS 表单）：「行」的契约是固定类型的单值
 * 控件，把一张表压成几行控件反而更难读。所以 `fields` 留空，界面由 `index.tsx`
 * 注册进 `ide.config.panel` 的面板承载。
 *
 * ## 来源为什么是"恒 ready 的空快照"
 *
 * `IdeConfigSource` 是节契约的必填项，页面**只在 `status: 'ready'` 时才渲染
 * 面板**。给 `unavailable` 就等于"面板不出现"，而且没有任何报错。这里没有可读
 * 的键，两个节都用共享的 {@link EMPTY_IDE_CONFIG_SOURCE}；两个面板各自取数、
 * 互不影响。
 *
 * ## 域描述
 *
 * 一个域由多个包声明时（Java 域还有 workbench / lang-java / build-maven /
 * build-gradle），`order` / `label` / `description` 必须逐字一致，否则登记簿在
 * 注册时抛。Java 域描述按 spec 写死在这里；票 03 的宿主声明必须用同一组值。
 * 「运行」域只有本包声明，文案键在本包 8 套字典里。
 */
import type { Context } from '@deepseek-ai/cordis'
import {
  EMPTY_IDE_CONFIG_SOURCE,
  type IdeConfigDomainRef,
  type IdeConfigGroup,
} from '@zhangzhian/dsh-ide-shared/ide-config'
import { t, type RunsLocaleKey } from './locale/index.js'

/** JDTLS 节的 id；也是 `ide.config.panel` 里面板的 id（页面按节 id 取面板）。 */
export const RUNS_IDE_CONFIG_JDTLS_SECTION_ID = 'runs.jdtls'

/** 「通用运行配置」节的 id；也是 `ide.config.panel` 里面板的 id。 */
export const RUNS_IDE_CONFIG_GENERAL_SECTION_ID = 'runs.general'

/**
 * JDTLS 节的域内 order：Java 域里 JDK 10 / Maven 20 / Gradle 30 / 语言服务 40 /
 * **JDTLS 50** / 高级 90（语言服务 40 由票 03 调整；JDTLS 必须排在它后面）。
 */
export const RUNS_IDE_CONFIG_JDTLS_ORDER = 50

/** 「通用运行配置」节的域内 order：「运行」域里只有这一节。 */
export const RUNS_IDE_CONFIG_GENERAL_ORDER = 10

/**
 * Java 域描述。
 *
 * ⚠️ **跨包契约**：工票 03（以及 workbench / lang-java / build-maven /
 * build-gradle 的域声明）必须给出逐字相同的 `id` / `order` / `label` /
 * `description`，否则同一域的两个节注册到一起时登记簿直接抛。
 */
export const RUNS_IDE_CONFIG_JAVA_DOMAIN: IdeConfigDomainRef = {
  id: 'java',
  order: 10,
  label: 'domain.java',
  description: 'domain.java.description',
}

/**
 * 「运行」工具域描述。
 *
 * spec 的域分配：运行（60）里只放通用运行配置（order 10）；JDTLS 不在这里。
 * 文案键在本包 8 套字典里（域只有本包声明）。
 */
export const RUNS_IDE_CONFIG_RUN_DOMAIN: IdeConfigDomainRef = {
  id: 'run',
  order: 60,
  label: 'domain.run',
  description: 'domain.run.description',
  group: 'base',
}

/**
 * `ctx.ideConfig` 的类型。
 *
 * ⚠️ 上面的 `Context` 必须真的被用到：shared 的 `declare module '@deepseek-ai/cordis'`
 * 只有在 cordis 的模块符号已从**同一个文件**解析过时才会并进真正的 `Context`。
 */
type IdeConfigRegistration = Context['ideConfig']

/** 本包在 profile 里的包名（「高级」节里显示节来源用）。 */
const OWNER = 'dsh-ide-runs'

/**
 * 造 `runs.jdtls` 节声明：JDTLS 归 Java 域。
 *
 * @returns 节声明；`translate` 绑 runs 自己的 locale 命名空间。
 */
export function createRunsJdtlsSection(): IdeConfigGroup {
  return {
    id: RUNS_IDE_CONFIG_JDTLS_SECTION_ID,
    order: RUNS_IDE_CONFIG_JDTLS_ORDER,
    domain: RUNS_IDE_CONFIG_JAVA_DOMAIN,
    owner: OWNER,
    label: 'settings.jdtls.title',
    keywords: ['run', 'runs', 'launch', 'debug', 'build', 'jdtls', 'java'],
    fields: [],
    source: EMPTY_IDE_CONFIG_SOURCE,
    translate: (key) => t(key as RunsLocaleKey),
  }
}

/**
 * 造 `runs.general` 节声明：通用只读运行配置归「运行」域。
 *
 * @returns 节声明；`translate` 绑 runs 自己的 locale 命名空间。
 */
export function createRunsGeneralSection(): IdeConfigGroup {
  return {
    id: RUNS_IDE_CONFIG_GENERAL_SECTION_ID,
    order: RUNS_IDE_CONFIG_GENERAL_ORDER,
    domain: RUNS_IDE_CONFIG_RUN_DOMAIN,
    owner: OWNER,
    label: 'settings.general.title',
    keywords: ['run', 'runs', 'launch', 'debug', 'build', 'config'],
    surface: 'diagnostics',
    fields: [],
    source: EMPTY_IDE_CONFIG_SOURCE,
    translate: (key) => t(key as RunsLocaleKey),
  }
}

/**
 * 把 IDE 配置节登记到 `ctx.ideConfig`（`index.tsx` 在动态 inject 回调里调）。
 *
 * 只登记「通用运行配置」：Java 语言服务统一由 workbench 生成的
 * `language-service.java` 节负责，`runs.jdtls` 的旧 JDTLS 表单不再占第二个
 * 「Java 语言服务」入口（用户可直接看到重复，属于已撤掉的重复菜单）。
 * `createRunsJdtlsSection` 保留导出供旧宿主兼容测试引用，但生产装配不登记它。
 *
 * @param registry - 外壳提供的登记面。
 * @returns 幂等注销闭包。
 */
export function installRunsIdeConfig(
  registry: Pick<IdeConfigRegistration, 'register'>,
): () => void {
  return registry.register(createRunsGeneralSection())
}
