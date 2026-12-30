/**
 * 「运行」工具窗：**运行配置 + 运行实例**（v3 的界面主体）。
 *
 * ## 为什么不是树
 *
 * v2 把扫描器的那棵树（provider → unit → target）当成了界面，结果一个小仓库
 * 就有 64 行"启动项"，而用户真正要的是"我建了哪些配置、现在跑着什么"。
 * 这一屏的结构就是答案：
 *
 * ```
 * 运行配置 (5)
 *   ▶ OrderServiceApplication   spring-boot · order-service
 *      ./mvnw -pl order-service spring-boot:run          ✎ ⌫
 *      ● :8083   running                     ■
 *   ▶ web: dev                   npm · web
 * ```
 *
 * 扫描器退役后**没有建议区**（ADR-0001）：启动项来自 gutter ▶ 或「AI 帮我配」
 * （后者只发提示词，配置仍由宿主算）。
 *
 * ## 交互对齐 IDEA
 *
 * - 行首 ▶：跑；有实例在跑时变绿、已经失败时变红（同一颗按钮承载状态）；
 * - 行内动作（编辑/删除）平时不显示，悬停或键盘聚焦才出现（`run-configs-styles.ts`）；
 * - 单击配置行 = 编辑（IDEA 的 Edit Configurations）；选中态仍会同步，供
 *   Shift+F10 / Shift+F9 使用。行内按钮（运行 / 调试 / 编辑 / 更多）各自生效，
 *   不冒泡触发行编辑。
 * - 实例挂在配置下面：状态点 + 端口 + 停止。
 *
 * ## 为什么这一屏**不拼命令**
 *
 * 编辑表单里能改 argv，但那是**用户**改；gutter 建配置走的是宿主
 * （`launch/materialize.ts`）。两者都不经过"客户端猜一条命令"。
 */
import { openProjectConfigAt, projectConfigOpenAvailable } from './project-config-open.js'
import { useCallback, useEffect, useState, type KeyboardEvent, type ReactNode } from 'react'
import type { LaunchConfig, RunTypeView, WorkspaceToolchainsView } from '../launch/contract.js'
import type { RunRecord } from '../contract.js'
import { isLiveRun } from '../view.js'
import { useLaunchConfigs, runsOfConfig } from './launch-store.js'
import { takeRunConfigEdit, subscribeRunConfigEdits } from './config-editor.js'
import { capabilitySupportOf } from './capability-view.js'
import { debugSupportOf } from './debug-support.js'
import { originChipOf, originDetailOf } from './origin-label.js'
import { useLiveRuns } from './live-store.js'
import { installRunConfigsStyles } from './run-configs-styles.js'
import { runsClient } from './remote.js'
import { stopRunWithDev } from './services-rerun.js'
import { askSession, type SessionPromptServices } from './session-prompt.js'
import { localized, t } from './locale/index.js'
import {
  IconEditOutlineMedium,
  IconEllipsisOutlineRegular,
  IconPlayOutlineMedium,
  IconPlusOutlineMedium,
  IconRefreshOutlineMedium,
  IconSparkleMedium,
  IconStopFillMedium,
} from '@deepseek-ai/dsh-client-ui-primitives'
import { IconDebug } from './services-icons.js'
import { configFromDraft, draftOf, emptyDraft, type RunConfigDraft } from './run-config-form.js'
import { RunConfigDialog } from './run-config-dialog.js'
import { PaneContextMenu, type PaneMenuItem } from './pane-menu.js'
import { membershipMenuItems, toggleServiceMember } from './service-membership.js'

/** 面板 props。 */
export interface RunConfigsPaneProps {
  /** 目标会话（远程调用拿它换工作区作用域）。 */
  readonly sessionId: string
  /** 「AI 帮我配」要用的会话服务读取函数（拿不到时按钮说明原因）。 */
  readonly sessionPrompt?: SessionPromptServices
  /** 当前选中的实例（开发面板运行页用；省略 = 不选中，控制台显示全部）。 */
  readonly selectedRunId?: string
  /** 点一条实例 → 选中它（控制台只看它的日志）。 */
  readonly onSelectRun?: (runId: string) => void
  /**
   * 当前选中的运行配置（票 02：Shift+F10 / Shift+F9 的启动目标）。
   *
   * 和 `selectedRunId` 不是一回事：一个是"我看哪条实例的日志"，一个是"快捷键跑哪条
   * 配置"。用户点配置行 / 点行内启动按钮 / 点某条实例时都会一起更新。
   */
  readonly selectedConfigId?: string
  /** 选中一条运行配置（写回 `run-pane-store`）。 */
  readonly onSelectConfig?: (configId: string) => void
}

/**
 * 配置种类 → 短标签（IDEA 里那一列 Type）。
 *
 * ★ 票 13：`kind` 是**开放集合**（插件注册的模板可以任意拓展），未知值原样显示，
 * 不许渲染成 `undefined`。
 */
const KIND_LABEL: Readonly<Record<string, string | undefined>> = {
  'spring-boot': 'spring-boot',
  'java-application': 'java',
  'maven-goal': 'maven',
  'gradle-goal': 'gradle',
  'npm-script': 'npm',
  compose: 'compose',
  command: 'command',
}

const MORE_ACTIONS = { zh: '更多操作', en: 'More actions' } as const
const OPEN_CONFIG = {
  zh: '点击编辑运行配置（Shift+F10 运行 / Shift+F9 调试）',
  en: 'Click to edit this configuration (Shift+F10 run / Shift+F9 debug)',
} as const


/**
 * 「运行」工具窗。
 * @param props - 见 {@link RunConfigsPaneProps}。
 * @returns 面板。
 */
export function RunConfigsPane({
  sessionId,
  sessionPrompt,
  selectedRunId,
  onSelectRun,
  selectedConfigId,
  onSelectConfig,
}: RunConfigsPaneProps): ReactNode {
  installRunConfigsStyles()
  const { state, actions } = useLaunchConfigs(sessionId)
  const runs = useLiveRuns(sessionId)

  /** 正在编辑的那条（undefined = 没有在编辑）。 */
  const [draft, setDraft] = useState<RunConfigDraft | undefined>(undefined)
  /**
   * 「复制配置」的源配置（票 02）。
   *
   * 复制出来的表单 `id === ''`（宿主会建一条新的），但 `kind` / `run.via` /
   * `anchor` / `module` 这些**不在表单里编辑**的字段必须从源配置继承 —— 否则复制
   * 一条 Java 配置会变成一条 command 配置。所以保存时用这个而不是 `undefined`。
   */
  const [copyOf, setCopyOf] = useState<LaunchConfig | undefined>(undefined)
  /**
   * 这个工作区可选/生效的工具链（JDK 下拉的数据源，票 03 的 `launchToolchains`）。
   *
   * 拉失败不影响编辑：下拉只有「继承」一项，用户仍可保存其它字段。
   */
  const [toolchains, setToolchains] = useState<WorkspaceToolchainsView | undefined>(undefined)
  /** 已装语言插件注册的运行配置模板（「启动方式」选择只有在模板声明 fallback 时才出现）。 */
  const [runTypes, setRunTypes] = useState<RunTypeView[] | undefined>(undefined)
  /**
   * 运行配置行的右键菜单（票 05）。
   *
   * 入口是「添加到服务 / 从服务移除」：成员身份跟配置走、跨会话记住；切换后由
   * `run-routing.ts` 的驱动按新身份重算窗口（在跑的实例跟着搬）。
   */
  const [rowMenu, setRowMenu] = useState<
    | {
        readonly x: number
        readonly y: number
        readonly config: LaunchConfig
        readonly mode: 'context' | 'actions'
      }
    | undefined
  >(undefined)

  /** 挂载时预取模板与工具链；失败不猜字段，真正打开编辑器时会给出可读错误。 */
  useEffect(() => {
    const face = runsClient()
    if (face === undefined) return
    let cancelled = false
    void face.runs.launchToolchains(sessionId).then((result) => {
      if (!cancelled && result.ok) setToolchains(result.value)
    })
    void face.runs.launchRunTypes().then((result) => {
      if (!cancelled && result.ok) setRunTypes(result.value)
    })
    return () => {
      cancelled = true
    }
  }, [sessionId])

  /**
   * 打开编辑器前确保拿到最新模板与工具链表：字段由模板视图决定，不能拿旧闭包
   * 或“未知类型”去猜。工具链读取失败不阻塞编辑，只有模板不可用才拒绝打开。
   */
  const openEditor = useCallback(
    async (config?: LaunchConfig, copySource?: LaunchConfig): Promise<void> => {
      const face = runsClient()
      if (face === undefined) {
        actions.fail(t('panel.clientConnectedHost'))
        return
      }
      let types: RunTypeView[]
      try {
        const [typesResult, toolchainsResult] = await Promise.all([
          face.runs.launchRunTypes(),
          face.runs.launchToolchains(sessionId),
        ])
        if (!typesResult.ok) {
          actions.fail(t('rc.templatesUnavailable'))
          return
        }
        types = typesResult.value
        setRunTypes(types)
        if (toolchainsResult.ok) setToolchains(toolchainsResult.value)
      } catch {
        actions.fail(t('rc.templatesUnavailable'))
        return
      }
      const kind = copySource?.kind ?? config?.kind ?? 'command'
      const template = types.find((entry) => entry.id === kind)
      if (template?.editor === undefined) {
        actions.fail(
          config === undefined && copySource === undefined
            ? t('rc.templatesUnavailable')
            : t('rc.templateMissing', { p1: kind }),
        )
        return
      }
      actions.clearError()
      if (copySource !== undefined) {
        setCopyOf(copySource)
        setDraft({
          ...draftOf(copySource, template.editor),
          id: '',
          name: `${copySource.name} ${t('rc.copySuffix')}`,
        })
        return
      }
      setCopyOf(undefined)
      setDraft(config === undefined ? emptyDraft(template) : draftOf(config, template.editor))
    },
    [actions, sessionId],
  )

  /*
   * gutter 菜单的「打开运行配置」经模块级请求进入同一个 openEditor，没有第二套表单。
   */
  useEffect(() => {
    const openRequested = (requested: LaunchConfig): void => {
      void openEditor(requested)
    }
    const pending = takeRunConfigEdit(sessionId)
    if (pending !== undefined) openRequested(pending)
    return subscribeRunConfigEdits((request) => {
      if (request.sessionId === sessionId) openRequested(request.config)
    })
  }, [openEditor, sessionId])

  const save = useCallback((): void => {
    if (draft === undefined) return
    const base = draft.id === '' ? copyOf : state.configs.find((item) => item.id === draft.id)
    const kind = base?.kind ?? draft.kind
    const editor = runTypes?.find((entry) => entry.id === kind)?.editor
    if (editor === undefined) {
      actions.fail(t('rc.templatesUnavailable'))
      return
    }
    const built = configFromDraft(draft, base, editor)
    if (!built.ok) {
      actions.fail(built.error)
      return
    }
    void actions.save(built.config).then((ok) => {
      if (!ok) return
      setDraft(undefined)
      setCopyOf(undefined)
    })
  }, [actions, copyOf, draft, runTypes, state.configs])

  /** 取消编辑 / 取消复制（两者都要把复制源收掉，否则下次新建会误继承字段）。 */
  const cancelEdit = useCallback((): void => {
    setDraft(undefined)
    setCopyOf(undefined)
    actions.clearError()
  }, [actions])

  /**
   * 停一条实例（状态由 `runs/live` 推回来，这里不自己改）。
   *
   * 票 09 收口：attach 到 run 上的热更新不能再用 `devStop`（它只认 legacy 会话，
   * 停不掉 attach 会话）。有 `record.dev` 的实例先 `devDetach` 收监听再
   * `runs.stop`；普通实例直接停 —— 与窗口工具条 / 服务窗走同一个
   * `stopRunWithDev()`。
   */
  const stop = useCallback(
    (run: RunRecord): void => {
      void stopRunWithDev(sessionId, run).then((result) => {
        if (!result.ok) actions.fail(result.reason)
      })
    },
    [actions, sessionId],
  )

  /*
   * 票 08：这个工作区有没有可用 JDK。`toolchains` 还没加载时不算缺（别闪烁），
   * 启动失败 reason 提到 JDK/工具链也算 —— 用户点过运行才知道缺，那条错误同样
   * 要能一键去配置。
   */
  /*
   * 票 05：缺工具链提示按**运行模板的 toolchainKind** 判，不再写死 JDK。
   * 只在这条工作区真的需要它（有对应配置）且工具链候选为空时提示。
   */
  const requiredKinds = new Set<string>()
  for (const config of state.configs) {
    const kind = runTypes?.find((entry) => entry.id === config.kind)?.toolchainKind?.trim()
    if (kind !== undefined && kind !== '') requiredKinds.add(kind)
  }
  const missingToolchainKind =
    toolchains === undefined
      ? undefined
      : [...requiredKinds].find((kind) => {
          if (kind === 'jdk') {
            return toolchains.entries.every((entry) => entry.kind !== 'jdk') && toolchains.resolved.jdk === undefined
          }
          return toolchains.entries.every((entry) => entry.kind !== kind)
        })
  const errorMentionsToolchain =
    state.error !== undefined && /jdk|toolchain|java_home|maven|python|node/iu.test(state.error)
  const needsToolchainHint = (missingToolchainKind !== undefined || errorMentionsToolchain) && projectConfigOpenAvailable()

  /*
   * 编辑表单是独立弹窗：列表保持原样，不因编辑被替换或撑高；Modal 负责
   * 遮罩 / 焦点循环 / Esc；这里只决定当前草稿用哪份模板视图与来源配置。
   */
  const editingTemplate = draft === undefined ? undefined : runTypes?.find((entry) => entry.id === draft.kind)
  const editingBase =
    draft === undefined ? undefined : draft.id === '' ? copyOf : state.configs.find((item) => item.id === draft.id)

  return (
    <div className="dsh-runs-cfg" data-devtools-run-configs="">
      <header className="dsh-runs-cfg-head">
        <span className="dsh-runs-cfg-title">{t('rc.title', { p1: state.configs.length })}</span>
        <button
          type="button"
          className="dsh-runs-cfg-tool"
          title={t('rc.newConfig')}
          aria-label={t('rc.newConfig')}
          onClick={() => {
            void openEditor()
          }}
        >
          <IconPlusOutlineMedium size={14} />
        </button>
        <button
          type="button"
          className="dsh-runs-cfg-tool"
          title={t('rc.refresh')}
          aria-label={t('rc.refresh')}
          disabled={state.loading}
          onClick={() => actions.refresh()}
        >
          <IconRefreshOutlineMedium size={14} />
        </button>
      </header>

      {state.error === undefined || draft !== undefined ? null : (
        <p className="dsh-runs-cfg-note is-error">{state.error}</p>
      )}
      {state.notice === undefined ? null : <p className="dsh-runs-cfg-note">{state.notice}</p>}

      {/*
        票 08：缺 JDK 时就地给可行动的下一步（不阻塞、不做全局横幅）。
        两条来源：工具链探测里没有 jdk；或最近一次启动失败的 reason 提到 JDK/工具链。
      */}
      {needsToolchainHint ? (
        <div className="dsh-runs-cfg-note is-warn" data-runs-needs-toolchain="">
          <span>
            {missingToolchainKind === undefined || missingToolchainKind === 'jdk'
              ? t('rc.missingJdk')
              : t('rc.missingToolchain', { p1: missingToolchainKind })}
          </span>
          {projectConfigOpenAvailable() ? (
            <button
              type="button"
              className="dsh-runs-cfg-btn"
              onClick={() => {
                const reason = openProjectConfigAt(sessionId, 'toolchain')
                if (reason !== undefined) actions.fail(reason)
              }}
            >
              {t('rc.goConfigure')}
            </button>
          ) : null}
        </div>
      ) : null}

      {state.loading && state.configs.length === 0 ? (
        <p className="dsh-runs-cfg-empty">{t('rc.loading')}</p>
      ) : null}

      <ul className="dsh-runs-cfg-list">
        {state.configs.map((config) => {
          const runSupport = capabilitySupportOf(config.capability?.run)
          const debugSupport = debugSupportOf(config)
          const isSelectedConfig = selectedConfigId === config.id
          const selectThis = (): void => onSelectConfig?.(config.id)
          const openConfigEditor = (): void => {
            selectThis()
            void openEditor(config)
          }
          const instances = runsOfConfig(runs, config.id)
          const live = instances.filter((run) => isLiveRun(run))
          const failed = instances.filter((run) => run.status === 'failed')
          const glyphClass =
            live.length > 0 ? 'dsh-runs-cfg-glyph is-live' : failed.length > 0 ? 'dsh-runs-cfg-glyph is-failed' : 'dsh-runs-cfg-glyph'
          return (
            <li
              key={config.id}
              className={`dsh-runs-cfg-item${isSelectedConfig ? ' is-selected' : ''}`}
              data-runs-cfg-selected={isSelectedConfig ? 'true' : 'false'}
              onContextMenu={(event) => {
                event.preventDefault()
                selectThis()
                setRowMenu({ x: event.clientX, y: event.clientY, config, mode: 'context' })
              }}
            >
              <div
                className="dsh-runs-cfg-main"
                title={localized(OPEN_CONFIG)}
                onClick={openConfigEditor}
              >
                <button
                  type="button"
                  className={glyphClass}
                  data-runs-cfg-run={runSupport.supported ? 'enabled' : 'disabled'}
                  aria-label={runSupport.supported ? t('rc.run') : `${t('rc.run')} — ${runSupport.reason ?? ''}`}
                  title={runSupport.supported ? config.run.display : runSupport.reason}
                  disabled={!runSupport.supported || state.busy === `run:${config.id}`}
                  onClick={(event) => {
                    event.stopPropagation()
                    selectThis()
                    void actions.run(config.id, 'run')
                  }}
                >
                  <IconPlayOutlineMedium size={14} />
                </button>
                <span className="dsh-runs-cfg-name" title={config.name}>
                  {config.name}
                </span>
                <span className="dsh-runs-cfg-actions">
                  {debugSupport.supported ? (
                    <button
                      type="button"
                      className="dsh-runs-cfg-btn"
                      data-runs-cfg-debug="enabled"
                      title={t('rc.debug')}
                      aria-label={t('rc.debug')}
                      disabled={state.busy === `run:${config.id}`}
                      onClick={(event) => {
                        event.stopPropagation()
                        selectThis()
                        void actions.run(config.id, 'debug')
                      }}
                    >
                      <IconDebug size={13} />
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className="dsh-runs-cfg-btn"
                    title={t('rc.edit')}
                    aria-label={t('rc.edit')}
                    onClick={(event) => {
                      event.stopPropagation()
                      selectThis()
                      void openEditor(config)
                    }}
                  >
                    <IconEditOutlineMedium size={13} />
                  </button>
                  <button
                    type="button"
                    className="dsh-runs-cfg-btn"
                    title={localized(MORE_ACTIONS)}
                    aria-label={localized(MORE_ACTIONS)}
                    aria-haspopup="menu"
                    onClick={(event) => {
                      event.stopPropagation()
                      selectThis()
                      setRowMenu({ x: event.clientX, y: event.clientY, config, mode: 'actions' })
                    }}
                  >
                    <IconEllipsisOutlineRegular size={14} />
                  </button>
                </span>
              </div>

              <div className="dsh-runs-cfg-sub" onClick={openConfigEditor}>
                <span className="dsh-runs-cfg-chip">{KIND_LABEL[config.kind] ?? config.kind}</span>
                <span className="dsh-runs-cfg-cmd" title={config.run.display}>
                  {config.run.display}
                </span>
              </div>

              {instances.length === 0 ? null : (
                <div className="dsh-runs-cfg-insts">
                  {instances.slice(0, 4).map((run) => (
                    <InstanceRow
                      key={run.id}
                      run={run}
                      selected={selectedRunId === run.id}
                      {...(onSelectRun === undefined ? {} : { onSelect: () => onSelectRun(run.id) })}
                      onStop={() => stop(run)}
                    />
                  ))}
                </div>
              )}
            </li>
          )
        })}

      </ul>

      {draft !== undefined && editingTemplate?.editor !== undefined ? (
        <RunConfigDialog
          key={draft.id === '' ? 'new' : `edit-${draft.id}`}
          draft={draft}
          view={editingTemplate.editor}
          templateLabel={editingTemplate.label}
          {...(editingBase === undefined ? {} : { base: editingBase })}
          {...(toolchains === undefined ? {} : { toolchains })}
          {...(state.error === undefined ? {} : { error: state.error })}
          onChange={setDraft}
          onCancel={cancelEdit}
          onSave={save}
          busy={state.busy === 'save'}
        />
      ) : null}

      {state.configs.length === 0 && draft === undefined ? (
        <div className="dsh-runs-cfg-empty">
          <p>{t('rc.empty')}</p>
          {/*
           * 「AI 帮我配」：把提示词发进当前会话，模型用 `run_config_add` 建配置。
           * ⚠️ 它**只发提示词**，不替用户执行 —— 模型给的是文件路径，命令仍由宿主算。
           */}
          <button
            type="button"
            className="dsh-runs-cfg-btn"
            title={t('panel.letAiRead')}
            onClick={() => {
              void askSession(sessionPrompt, sessionId, [
                '帮我把这个工作区的运行配置配好。',
                '',
                '步骤：',
                '1. 先调 run_config_list 看看已经有哪些配置，避免重复。',
                '2. 读项目自己的说明与脚本（README、package.json 的 scripts、pnpm-workspace.yaml、',
                '   docker-compose*.yml、Makefile、scripts/ 与根目录下的 *.sh），判断开发时真正要起什么：',
                '   · 要：应用服务（每个可能会改的服务各一个 main 类）、它们依赖的中间件（compose）',
                '   · 不要：build / test / lint / 打包 / 发布脚本，库模块，示例代码',
                '   · 前端只挑一个 dev server（通常是 dev / start / serve）',
                '3. 调 run_config_add，参数是**文件路径**：Java 文件填主类所在的 .java，前端填 package.json。',
                '4. 最后用一两句话说明你建了哪些、为什么，以及被拒的文件是什么原因。',
                '',
                '★ 只给文件路径，不要自己拼命令 —— 命令由宿主读磁盘算。',
              ].join('\n')).then((result) => {
                if (!result.ok) actions.fail(result.reason ?? '?')
                else actions.notice(t('panel.promptWasSent'))
              })
            }}
          >
            <IconSparkleMedium size={12} />
            {t('panel.findLaunchables')}
          </button>
        </div>
      ) : null}

      {rowMenu === undefined ? null : (
        <PaneContextMenu
          open
          x={rowMenu.x}
          y={rowMenu.y}
          items={
            rowMenu.mode === 'actions'
              ? [
                  { id: 'edit', label: t('rc.edit') },
                  { id: 'copy', label: t('rc.copy') },
                  { id: 'delete', label: t('rc.delete') },
                  ...membershipMenuItems(rowMenu.config).map((item, index) =>
                    index === 0 ? { ...item, separatorBefore: true } : item,
                  ),
                ]
              : membershipMenuItems(rowMenu.config)
          }
          onSelect={(id) => {
            const target = rowMenu.config
            if (id === 'edit') void openEditor(target)
            else if (id === 'copy') void openEditor(undefined, target)
            else if (id === 'delete') void actions.remove(target.id)
            else void toggleServiceMember(sessionId, target)
          }}
          onClose={() => setRowMenu(undefined)}
        />
      )}
    </div>
  )
}

/**
 * 一条实例的小行。
 *
 * 点整行 = 选中它（开发面板运行页的控制台只看它的日志）；右侧的 ■ 是停止，
 * 单独 stopPropagation，避免"想停却先选中"。
 */
function InstanceRow({
  run,
  selected,
  onSelect,
  onStop,
}: {
  run: RunRecord
  selected?: boolean
  onSelect?: () => void
  onStop: () => void
}): ReactNode {
  const port = run.ports[0]?.port
  const status =
    run.status === 'running'
      ? 'is-running'
      : run.status === 'starting' || run.status === 'stopping'
        ? 'is-starting'
        : run.status === 'queued'
          ? 'is-queued'
          : run.status === 'failed'
            ? 'is-failed'
            : ''
  const note =
    run.failure ??
    run.note ??
    (run.status === 'queued' ? t('live.queued') : run.status === 'starting' ? 'starting' : run.status)
  // 票 04：实例行显示来源（旧记录 → unknown，见 origin-label.ts 的兜底）。
  const origin = originChipOf(run.origin)
  return (
    <div
      className={`dsh-runs-cfg-inst${selected === true ? ' is-selected' : ''}${run.status === 'failed' ? ' is-failed' : ''}`}
      data-runs-cfg-inst-origin={run.origin?.source ?? 'unknown'}
      {...(onSelect === undefined
        ? {}
        : {
            role: 'button',
            tabIndex: 0,
            'aria-pressed': selected === true,
            title: `${t('rc.selectInstance')}\n${t('svc.origin')}: ${originDetailOf(run.origin)}`,
            onClick: onSelect,
            onKeyDown: (event: KeyboardEvent<HTMLDivElement>) => {
              if (event.key !== 'Enter' && event.key !== ' ') return
              event.preventDefault()
              onSelect()
            },
          })}
    >
      <span className={`dsh-runs-cfg-dot ${status}`.trim()} />
      <span className="dsh-runs-cfg-chip" data-runs-cfg-inst-origin-chip={run.origin?.source ?? 'unknown'}>
        {origin}
      </span>
      {port === undefined ? null : <span className="dsh-runs-cfg-port">:{port}</span>}
      <span className="dsh-runs-cfg-inst-note" title={note}>
        {note}
      </span>
      {isLiveRun(run) ? (
        <button
          type="button"
          className="dsh-runs-cfg-btn"
          title={t('live.stop')}
          aria-label={t('live.stop')}
          onClick={(event) => {
            // 停止是行内动作：不能顺带把这一行选中（也更不能冒泡到行点击）。
            event.stopPropagation()
            onStop()
          }}
        >
          <IconStopFillMedium size={10} />
        </button>
      ) : null}
    </div>
  )
}
