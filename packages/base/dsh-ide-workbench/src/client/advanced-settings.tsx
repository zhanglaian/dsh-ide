/**
 * 每个生成域的只读「高级」节面板：全局设置文件、读取诊断、节来源。
 *
 * ## 为什么是这个组合
 *
 * 按 kind / service 拆成单节后，每节的面板只该管自己那一件设置（环境面板只画
 * 一个工具链、语言服务面板只画一张卡）。「设置文件在哪、这份文件读的时候有没有
 * 问题、这个域的节都是谁贡献的」是**域级**信息，按节重复一遍会让同一个路径出现
 * 五次。所以 workbench 为每个自己生成的域注册一个固定 order 90 的高级节，把这三
 * 类信息收在一处（spec「节从哪里来」）。
 *
 * 面板只读：没有输入框、没有按钮，不写任何设置。
 *
 * ## 数据从哪来
 *
 * - 设置文件 / 诊断：workbench 注册节时已经拿过一份 catalog（见 `ide-config.ts`），
 *   由控制器把「当前 catalog 的文件状态」传给面板。**这份状态是装配时的快照**：
 *   控制器 `update()` 被再次调用时订阅会通知重渲染，但生产环境没有 catalog 轮询 /
 *   变更订阅，所以它不会自己刷新（与 US16 的 catalog 变更订阅同一条后续）。
 * - 节来源：从登记簿读这个域里的所有节（包括别的包贡献的，例如 Java 域里的
 *   `runs.jdtls`），取节 id + 贡献方 + 已翻译的节标题。登记簿变化时重渲染。
 *
 * ## 文案
 *
 * 全部走 workbench 自己的 locale；诊断串复用环境页的映射
 * （{@link environmentSettingsDiagnosticOf}），不在两个面板里各写一份。
 */
import { useEffect, useState, type ReactNode } from 'react'
import { t } from './locale/index.js'
import { environmentSettingsDiagnosticOf } from './environment-settings.js'

/** catalog 里「高级」面板需要的文件状态（全局设置文件 + 读取诊断）。 */
export interface AdvancedSettingsCatalogLike {
  readonly path: string
  readonly exists: boolean
  readonly diagnostics: readonly string[]
}

/** 节来源列表项（面板里一行）。 */
export interface AdvancedSettingsSectionSource {
  /** 节 id（也是面板 id；排障时按它找登记方）。 */
  readonly id: string
  /** 已翻译的节标题。 */
  readonly label: string
  /** 贡献方包名；catalog 没带来源时省略。 */
  readonly owner?: string
}

/** 纯视图的 props（SSR 测试直接喂）。 */
export interface AdvancedSettingsViewProps {
  readonly catalog: AdvancedSettingsCatalogLike | undefined
  readonly sections: readonly AdvancedSettingsSectionSource[]
}

/**
 * 只读「高级」面板的**纯视图**：文件状态一行 + 诊断列表 + 节来源列表。
 *
 * @param props - 见 {@link AdvancedSettingsViewProps}。
 * @returns 面板正文。
 */
export function AdvancedSettingsView(props: AdvancedSettingsViewProps): ReactNode {
  const { catalog, sections } = props
  return (
    <div className="dsh-wb-advanced" data-wb-advanced-settings="">
      {catalog === undefined ? (
        <p className="dsh-wb-advanced-note" data-wb-advanced-loading="">
          {t('advancedSettings.loading')}
        </p>
      ) : (
        <>
          <div className="dsh-wb-advanced-row" data-wb-advanced-file={catalog.path}>
            <span className="dsh-wb-advanced-path">{t('advancedSettings.file', { p1: catalog.path })}</span>
            {catalog.exists ? null : (
              <span className="dsh-wb-advanced-missing" data-wb-advanced-no-file="">
                {t('advancedSettings.noFile')}
              </span>
            )}
          </div>
          {catalog.diagnostics.length === 0 ? null : (
            <div className="dsh-wb-advanced-block" data-wb-advanced-diagnostics="">
              <div className="dsh-wb-advanced-title">{t('advancedSettings.diagnosticsTitle')}</div>
              <ul className="dsh-wb-advanced-list">
                {catalog.diagnostics.map((raw, index) => {
                  const diagnostic = environmentSettingsDiagnosticOf(raw)
                  return (
                    <li
                      className="dsh-wb-advanced-diagnostic"
                      key={`${raw}:${String(index)}`}
                      data-wb-advanced-diagnostic={raw}
                    >
                      {t(diagnostic.key, diagnostic.params)}
                    </li>
                  )
                })}
              </ul>
            </div>
          )}
        </>
      )}
      <div className="dsh-wb-advanced-block" data-wb-advanced-sources="">
        <div className="dsh-wb-advanced-title">{t('advancedSettings.sourcesTitle')}</div>
        {sections.length === 0 ? (
          <p className="dsh-wb-advanced-note" data-wb-advanced-no-sources="">
            {t('advancedSettings.noSources')}
          </p>
        ) : (
          <ul className="dsh-wb-advanced-list">
            {sections.map((section) => (
              <li className="dsh-wb-advanced-source" key={section.id} data-wb-advanced-source={section.id}>
                <code className="dsh-wb-advanced-source-id">{section.id}</code>
                <span className="dsh-wb-advanced-source-label">{section.label}</span>
                <span
                  className="dsh-wb-advanced-source-owner"
                  data-wb-advanced-source-owner={section.owner ?? ''}
                >
                  {section.owner ?? t('advancedSettings.sourceUnknown')}
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  )
}

/** 常驻面板的 props（数据由 `ide-config.ts` 的控制器给，面板本身零 prop）。 */
export interface AdvancedSettingsSectionProps {
  /** 当前 catalog 的文件状态；catalog 还没到 / 旧宿主时为 undefined。 */
  readonly getCatalog: () => AdvancedSettingsCatalogLike | undefined
  /** 当前域里的节（含别的包贡献的）。 */
  readonly getSections: () => readonly AdvancedSettingsSectionSource[]
  /** 数据变化通知（catalog 更新 / 登记簿变化）；省略 = 只在挂载时取一次。 */
  readonly subscribe?: (listener: () => void) => () => void
}

/**
 * 「高级」节面板的常驻组件。
 *
 * SSR 里 effect 不执行：直接用首次渲染时 getter 的当前值，测试可以直接断言。
 * @param props - 见 {@link AdvancedSettingsSectionProps}。
 * @returns 面板正文。
 */
export function AdvancedSettingsSection(props: AdvancedSettingsSectionProps): ReactNode {
  const [, setRevision] = useState(0)
  useEffect(() => {
    if (props.subscribe === undefined) return undefined
    return props.subscribe(() => {
      setRevision((previous) => previous + 1)
    })
  }, [props.subscribe])
  return <AdvancedSettingsView catalog={props.getCatalog()} sections={props.getSections()} />
}
