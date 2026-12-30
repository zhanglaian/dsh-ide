/**
 * Git **只读配置**节的 panel：一组当前生效值 + 一句「改哪里」。
 *
 * ## 从哪来
 *
 * 票 06 把 AI 提交信息搬进「IDE 配置」的 Git 域后，旧设置页只剩这块只读网格。
 * 票 13 把它也搬进 Git 域（页面 / 旧页签一起删除），Domain-first 收口时按
 * spec.md:179 拆成独立节 `git.config`（order 90），所以这里只是旧
 * `settings.tsx` 的只读部分，**没有**任何可改控件。
 *
 * ## 为什么是独立节 / 独立面板
 *
 * 提交信息节（`git`）与只读配置节（`git.config`）是两件事，各自注册一块
 * `ide.config.panel`（id = 节 id）。14 个只读项做成行会把编辑器挤到后面，也不便
 * 按旧页的三段语义阅读；所以节里没有字段，内容全由这块面板承担。
 *
 * ## 数据
 *
 * `git/effectiveConfig` 一次读完；改它要改 profile 的 `cordis.patch.yml` 再重启。
 * 按语义分三段（启用/面板/工具、同步与安全、扫描与日志）：14 项平铺时用户找不到
 * 重点。加载失败只在本块给一句可读原因，不影响上面的 AI 编辑器。
 *
 * ## 样式为什么是手写 CSS 而不是平台的 `SettingsValueField`
 *
 * 平台原语只渲染单行 `<input>`，而这里是一张只读网格；所以照抄平台设置表单的
 * 度量与令牌（0.5px 分隔线、`bg-layer-2` 底、`border-l2` 边），类名沿用本包的
 * `dsh-git-` 前缀（仓库级回归要求同一个 `.dsh-*` 类名只能在一个包里定义）。
 *
 * ⚠️ 下面这段 CSS 是**模板字符串**，里面不能出现反引号（会提前闭合，踩过）。
 */
import { useEffect, useState, type ReactNode } from 'react'
import { gitClient, type GitEffectiveConfig } from './remote.js'
import { t, type GitLocaleKey } from './locale/index.js'

/**
 * 等宽字体栈。
 *
 * ⚠️ 平台主题表里**没有** `--dsw-font-mono-family`（只有 markdown 那几个），所以
 *    只能写栈。这一段在模板字符串**外**，注释里可以有反引号。
 */
const MONO = "ui-monospace, SFMono-Regular, Menlo, Consolas, 'Liberation Mono', monospace"

/** 这一块的样式（度量照抄平台 `settings-form/fields.module.css`）。 */
const LOADER_CONFIG_CSS = `
/* 只读抽屉里的正文：三组生效值收在一张浅底卡片里，用发丝线分段。 */
.dsh-git-loader { width: 100%; margin-top: 0; color: var(--dsw-alias-label-primary); font-family: var(--dsw-font-family); font-size: 13px; line-height: 1.5; }
.dsh-git-groups { display: flex; flex-direction: column; overflow: hidden; border: .5px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-md); background: var(--dsw-alias-bg-module-platform); }
.dsh-git-section { margin-top: 0; padding: 13px 16px; border-top: .5px solid var(--dsw-alias-border-l1); }
.dsh-git-section:first-child { border-top: 0; }
.dsh-git-section-head { display: flex; align-items: center; gap: 8px; margin-bottom: 8px; }
.dsh-git-section-head > h4 { flex: 1; min-width: 0; margin: 0; font-size: 11px; font-weight: 600; letter-spacing: .04em; color: var(--dsw-alias-label-tertiary); }
/* 键在上、值在下；列数自适应，长枚举值直接换行而不是被省略号截断。 */
.dsh-git-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); gap: 8px 22px; margin: 0; padding: 0; border: 0; background: transparent; font-family: ${MONO}; }
.dsh-git-cell { display: flex; flex-direction: column; gap: 1px; min-width: 0; }
.dsh-git-key { flex: none; font-size: 11px; line-height: 17px; color: var(--dsw-alias-label-secondary); }
.dsh-git-value { min-width: 0; overflow-wrap: anywhere; color: var(--dsw-alias-label-primary); font-size: 12px; line-height: 18px; }
.dsh-git-note { margin: 14px 0 0; padding: 12px 0 0; border-top: .5px solid var(--dsw-alias-border-l1); font-size: 12px; line-height: 19px; color: var(--dsw-alias-label-secondary); }
.dsh-git-note.is-error { color: var(--dsw-alias-state-error-primary); }
`

/** 一个只读分组：标题键 + 行（行序 = 界面顺序）。 */
interface ConfigGroup {
  readonly titleKey: GitLocaleKey
  readonly rows: ReadonlyArray<readonly [string, (config: GitEffectiveConfig) => string]>
}

/**
 * 只读的 loader 配置，按语义分三段。
 *
 * ★ 分组不是装饰：14 项平铺时"为什么没有强推"要一行行扫，分组后一眼就能落到
 *   「同步与安全」那一段。
 * ★ `titleKey` 存**键名**而不是 `t()` 的结果：模块顶层求值的话，切语言后这一页
 *   还是旧词（locale 的约定，见 `locale/index.ts` 的说明）。
 */
const CONFIG_GROUPS: ReadonlyArray<ConfigGroup> = [
  {
    titleKey: 'settings.groupBasics',
    rows: [
      ['enabled', (config) => String(config.enabled)],
      ['panel', (config) => String(config.panel)],
      ['tools', (config) => String(config.tools)],
    ],
  },
  {
    titleKey: 'settings.groupSyncSecurity',
    rows: [
      // 这几项直接决定界面长什么样，值得露出来：用户问"为什么未跟踪文件没单独成组"时，
      // 答案就是 untrackedChanges。
      ['untrackedChanges', (config) => config.untrackedChanges],
      ['pullMode', (config) => config.pullMode],
      // 这几个决定"危险动作给不给入口"，用户最常问"为什么没有强推/为什么没有跳过钩子"。
      ['rebaseWhenSync', (config) => String(config.rebaseWhenSync)],
      // 「推送被拒时自动合并再重推」是这轮新加的默认行为，值得露出来：用户问
      // "为什么我推的时候它自己 merge 了"时，答案就是这一行。
      ['pushAutoSync', (config) => String(config.pushAutoSync)],
      ['allowForcePush', (config) => String(config.allowForcePush)],
      ['confirmForcePush', (config) => String(config.confirmForcePush)],
      ['alwaysSignOff', (config) => String(config.alwaysSignOff)],
      ['allowNoVerifyCommit', (config) => String(config.allowNoVerifyCommit)],
      [
        'credentialHelper',
        (config) => (config.credentialHelper === '' ? t('settings.leaveGlobalConfig') : config.credentialHelper),
      ],
    ],
  },
  {
    titleKey: 'settings.groupScanLog',
    rows: [
      ['repositoryScanMaxDepth', (config) => String(config.repositoryScanMaxDepth)],
      ['logLevel', (config) => config.logLevel],
    ],
  },
]

/** 读取状态。 */
interface LoaderConfigState {
  status: 'pending' | 'ok' | 'error'
  text: string
  config?: GitEffectiveConfig
}

/** 面板 props。 */
export interface GitLoaderConfigPanelProps {
  /**
   * 预载的 loader 配置（测试 / 嵌入别的宿主时用；槽框架不传它）。
   * 给了就不必等异步读 —— SSR 里 effect 不跑。
   */
  readonly initialConfig?: GitEffectiveConfig | undefined
}

/**
 * 只读 loader 配置面板。
 *
 * @param props - 可选的预载配置。
 * @returns 三段只读网格 + 一句「改哪里」。
 */
export function GitLoaderConfigPanel({ initialConfig }: GitLoaderConfigPanelProps = {}): ReactNode {
  const [state, setState] = useState<LoaderConfigState>(() =>
    initialConfig === undefined
      ? { status: 'pending', text: t('settings.readingHostConfiguration') }
      : { status: 'ok', text: '', config: initialConfig },
  )

  useEffect(() => {
    let alive = true
    const client = gitClient()
    if (client === undefined) {
      setState({ status: 'error', text: t('settings.remoteReady') })
      return () => {
        alive = false
      }
    }
    void client.git.effectiveConfig().then(
      (config) => {
        if (!alive) return
        if (!config.ok) {
          setState({ status: 'error', text: t('settings.failedReadEffective', { p1: JSON.stringify(config.error) }) })
          return
        }
        setState({ status: 'ok', text: '', config: config.value })
      },
      (error: unknown) => {
        if (alive) setState({ status: 'error', text: t('settings.unexpectedError', { p1: String(error) }) })
      },
    )
    return () => {
      alive = false
    }
  }, [])

  if (state.config === undefined) {
    return (
      <div className="dsh-git-loader" data-git-loader-config={state.status}>
        <style>{LOADER_CONFIG_CSS}</style>
        <p className={state.status === 'error' ? 'dsh-git-note is-error' : 'dsh-git-note'}>{state.text}</p>
      </div>
    )
  }

  const config = state.config
  return (
    <div className="dsh-git-loader" data-git-loader-config="ok">
      <style>{LOADER_CONFIG_CSS}</style>
      <div className="dsh-git-groups">
        {CONFIG_GROUPS.map((group) => (
          <div className="dsh-git-section" key={group.titleKey}>
            <div className="dsh-git-section-head">
              <h4>{t(group.titleKey)}</h4>
            </div>
            <div className="dsh-git-grid">
              {group.rows.map(([key, read]) => {
                const value = read(config)
                return (
                  <div className="dsh-git-cell" key={key}>
                    <span className="dsh-git-key">{key}</span>
                    <span className="dsh-git-value" title={value}>
                      {value}
                    </span>
                  </div>
                )
              })}
            </div>
          </div>
        ))}
      </div>

      <div className="dsh-git-note">
        {t('settings.changeReadOnly')} <code>devtools-git</code> {t('settings.configSection')}{' '}
        <code>config:</code> {t('settings.linePatchLoads')} <code>dev.patch.yml</code>
        {t('settings.onceInstalledProfile')} <code>cordis.patch.yml</code>
        {t('settings.thenRestartDsh')}
      </div>
    </div>
  )
}
