/**
 * 「AI 写提交信息」的**自定义面板**：注册进「IDE 配置」的 `ide.config.panel`
 * 子槽，按组 id `git` 渲染在 Git 组的行列表下方。
 *
 * ## 为什么从设置页搬出来
 *
 * 设置 → 开发工具 → Git 里那一块已经降级成一句提示（同一项两处可改是最容易
 * 出不一致的形态）。这块界面原样搬过来：provider / model / reasoningEffort /
 * prompt 四个编辑器、datalist 选择、草稿状态、保存与「全部恢复默认」。
 *
 * ## 和组里的行怎么分工
 *
 * - `enabled` 是组里的一行（由「IDE 配置」页的通用开关渲染），**本面板不再画
 *   第二个开关**；面板保存的补丁也显式不带 `enabled`，否则用户在行里刚切的开关
 *   会被面板里打开时读到的旧值覆盖回去；
 * - provider / model / reasoningEffort / prompt 是"改完点保存才生效"的长表单，
 *   固定行放不下，归本面板；
 * - 「全部恢复默认」仍发 `{ reset: true }`（删掉整个用户层、回到 loader 默认），
 *   这是现有行为，组行的「恢复默认」走另一条（写回 `configured.enabled`）。
 *
 * ## 为什么可以直接 SSR / 独立渲染
 *
 * 组件不读任何设置弹层的 context，也不 import 外壳包的组件：数据要么来自
 * `client`（运行时从 `gitClient()` 取），要么由 `initial` 预载（测试 / 将来嵌入
 * 别的宿主时用）。没数据时渲染一句可读的加载/失败说明，不白屏。
 *
 * 类名前缀仍是本包自己的 `dsh-git-`；只抄平台设置表单的度量与令牌，不抄类名。
 */
import { useEffect, useState, type ReactNode } from 'react'
import { Button, Switch, Tag } from '@deepseek-ai/dsh-client-ui-primitives'
import type {
  GitCommitMessageCatalog,
  GitCommitMessageReasoning,
  GitCommitMessageSettings,
  GitCommitMessageSettingsKey,
  GitCommitMessageSettingsPatch,
} from '../contract.js'
import { commitMessagePatchOf } from './ide-config.js'
import { t } from './locale/index.js'
import { gitClient, type GitClientFace } from './remote.js'

/**
 * 等宽字体栈。
 *
 * ⚠️ 平台主题表里没有 `--dsw-font-mono-family`，只能写栈。这一段在模板字符串
 * **外**，注释里可以有反引号。
 */
const MONO = "ui-monospace, SFMono-Regular, Menlo, Consolas, 'Liberation Mono', monospace"

/**
 * 面板的样式。
 *
 * 度量照抄平台 `settings-form/fields.module.css`（34px 控件高、13px label、
 * 12px hint、0.5px 分隔线、`bg-layer-3` 底、`border-l4` 边），和设置页一致。
 */
const PANEL_CSS = `
/* 嵌在「IDE 配置」组里：不设最大宽度（页面已给宽度），只继承字号/行高。 */
.dsh-git-ai-panel { padding: 2px 0 8px; color: var(--dsw-alias-label-primary); font-family: var(--dsw-font-family); font-size: 13px; line-height: 1.5; }
/* 小标题：组名已经在页面标题行报过，这里只说明"这一块是什么"。
   ★ 类名与旧设置页的 .dsh-git-section-head 分开：同一包内两条规则不同，合成一个
   类名时谁后注入谁生效（IDE 配置面板与旧页可能同时挂载）。 */
.dsh-git-commit-section-head { display: flex; align-items: center; gap: 8px; min-height: 28px; margin-top: 6px; }
.dsh-git-commit-section-head > h4 { flex: 1; min-width: 0; margin: 0; font-size: 12px; font-weight: 600; color: var(--dsw-alias-label-secondary); }
/* 旧设置页才显示的启用开关（IDE 配置外壳在场时开关是组里的行，面板不画第二份）。 */
.dsh-git-commit-switch { display: flex; align-items: flex-start; gap: 12px; padding: 14px 0; }
.dsh-git-commit-switch-main { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 4px; }
/* 字段行：label + 控件 + hint，行间一条 0.5px 分隔线 */
.dsh-git-field { display: flex; flex-direction: column; gap: 6px; padding: 14px 0; }
.dsh-git-field + .dsh-git-field, .dsh-git-note + .dsh-git-field { border-top: 0.5px solid var(--dsw-alias-border-l2); }
.dsh-git-head { display: flex; align-items: center; gap: 8px; }
.dsh-git-label { flex: 1; min-width: 0; font-size: 13px; font-weight: 500; }
.dsh-git-badges { flex: none; display: inline-flex; align-items: center; gap: 8px; }
.dsh-git-reset { border: none; background: none; padding: 0; font: inherit; font-size: 12px; line-height: 1.5; color: var(--dsw-alias-label-secondary); cursor: pointer; }
.dsh-git-reset:hover:not(:disabled) { color: var(--dsw-alias-label-primary); }
.dsh-git-reset:disabled { cursor: default; opacity: 0.5; }
.dsh-git-input, .dsh-git-textarea { width: 100%; box-sizing: border-box; border: 0.5px solid var(--dsw-alias-border-l4); border-radius: var(--dsw-radius-md); background: var(--dsw-alias-bg-layer-3); font: inherit; font-size: 13px; line-height: 1.5; color: var(--dsw-alias-label-primary); }
.dsh-git-input { height: 34px; padding: 0 12px; }
.dsh-git-textarea { padding: 8px 12px; min-height: 172px; resize: vertical; font-family: ${MONO}; font-size: 12px; line-height: 1.7; }
.dsh-git-input:focus-visible, .dsh-git-textarea:focus-visible { outline: none; border-color: var(--dsw-alias-state-business-primary); }
.dsh-git-input[aria-invalid='true'], .dsh-git-textarea[aria-invalid='true'] { border-color: var(--dsw-alias-state-error-primary); }
.dsh-git-input:disabled, .dsh-git-textarea:disabled { color: var(--dsw-alias-label-tertiary); cursor: default; }
.dsh-git-hint { margin: 0; font-size: 12px; line-height: 1.5; color: var(--dsw-alias-label-tertiary); }
.dsh-git-invalid { margin: 0; font-size: 12px; line-height: 1.5; color: var(--dsw-alias-state-error-primary); }
.dsh-git-note { margin: 0; padding: 12px 0 0; font-size: 12px; line-height: 1.5; color: var(--dsw-alias-label-tertiary); }
.dsh-git-note.is-error { color: var(--dsw-alias-state-error-primary); }
.dsh-git-footer { display: flex; align-items: center; gap: 8px; margin-top: 20px; padding-top: 16px; border-top: 0.5px solid var(--dsw-alias-border-l2); }
.dsh-git-status { flex: 1; min-width: 0; font-size: 12px; line-height: 1.5; color: var(--dsw-alias-label-tertiary); }
.dsh-git-status.is-error { color: var(--dsw-alias-state-error-primary); }
.dsh-git-meta { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-top: 12px; }
`

/** 面板要摊开的数据。 */
interface PanelState {
  readonly status: 'pending' | 'ok' | 'error'
  readonly text: string
  readonly settings?: GitCommitMessageSettings | undefined
  readonly catalog?: GitCommitMessageCatalog | undefined
}

/** 预载数据（测试 / 嵌入别的宿主时用；槽框架不传它）。 */
export interface CommitMessageSettingsPanelProps {
  /** Git Remote 调用面；缺省 = 已在 `apply()` 里装上的那一份。 */
  readonly client?: GitClientFace | undefined
  /** 已读到的设置与模型目录；给了就不再等异步读（SSR / 测试）。 */
  readonly initial?:
    | {
        readonly settings: GitCommitMessageSettings
        readonly catalog: GitCommitMessageCatalog
      }
    | undefined
  /**
   * 是否画「AI 生成提交信息」开关。
   *
   * 只有旧设置页（没有 IDE 配置外壳的组合）传 true —— 那时组里的行不存在，
   * 开关不能跟着一起消失。IDE 配置面板里开关是组里的那一行，这里保持不画。
   */
  readonly showEnabled?: boolean
}

/**
 * 「AI 写提交信息」面板。
 *
 * @param props - 可选的调用面与预载数据。
 * @returns 面板。
 */
export function CommitMessageSettingsPanel({
  client = gitClient(),
  initial,
  showEnabled = false,
}: CommitMessageSettingsPanelProps = {}): ReactNode {
  const [state, setState] = useState<PanelState>(() =>
    initial === undefined
      ? { status: 'pending', text: t('settings.readingHostConfiguration') }
      : { status: 'ok', text: '', settings: initial.settings, catalog: initial.catalog },
  )

  useEffect(() => {
    if (client === undefined) {
      setState({ status: 'error', text: t('settings.remoteReady') })
      return
    }
    let alive = true
    void Promise.all([client.git.commitMessageSettings(), client.git.commitMessageCatalog()]).then(
      ([settings, catalog]) => {
        if (!alive) return
        if (!settings.ok) {
          setState({ status: 'error', text: t('settings.failedReadAi', { p1: JSON.stringify(settings.error) }) })
          return
        }
        setState({
          status: 'ok',
          text: '',
          settings: settings.value,
          catalog: catalog.ok ? catalog.value : { providers: [], error: t('settings.failedReadModel') },
        })
      },
      (error: unknown) => {
        if (alive) setState({ status: 'error', text: t('settings.unexpectedError', { p1: String(error) }) })
      },
    )
    return () => {
      alive = false
    }
  }, [client])

  if (state.settings === undefined || state.catalog === undefined) {
    return (
      <div className="dsh-git-ai-panel" data-git-ai-panel={state.status}>
        <style>{PANEL_CSS}</style>
        <p className={state.status === 'error' ? 'dsh-git-note is-error' : 'dsh-git-note'}>{state.text}</p>
      </div>
    )
  }

  return (
    <AiSettingsForm
      client={client}
      settings={state.settings}
      catalog={state.catalog}
      showEnabled={showEnabled}
      onSaved={(next) => {
        setState((current) => ({ ...current, settings: next }))
      }}
    />
  )
}

/**
 * 一行字段：label（+「已覆盖」徽标与恢复默认）+ 控件 + 说明。
 *
 * @param props - 字段文案、状态、控件与操作。
 * @returns 一行字段。
 */
function Field({
  id,
  label,
  overridden,
  invalid,
  hint,
  invalidLabel,
  disabled,
  onReset,
  children,
}: {
  id: string
  label: string
  overridden: boolean
  invalid: boolean
  hint: string
  invalidLabel: string
  disabled: boolean
  onReset: () => void
  children: ReactNode
}): ReactNode {
  return (
    <div className="dsh-git-field">
      <div className="dsh-git-head">
        <label className="dsh-git-label" htmlFor={id}>
          {label}
        </label>
        {overridden ? (
          <span className="dsh-git-badges">
            <Tag tone="neutral">{t('settings.overridden')}</Tag>
            <button type="button" className="dsh-git-reset" disabled={disabled} onClick={onReset}>
              {t('settings.reset')}
            </button>
          </span>
        ) : null}
      </div>
      {children}
      {invalid ? <p className="dsh-git-invalid">{invalidLabel}</p> : <p className="dsh-git-hint">{hint}</p>}
    </div>
  )
}

/**
 * 表单本体（数据已就绪）。
 *
 * 「已覆盖」和「恢复默认」都对着**用户层**算（`settings.customizedKeys`）：宿主
 * 报告某个键被用户存过就是覆盖，哪怕值等于部署默认。单行「恢复默认」把草稿改回
 * 部署默认，保存后这个键才会从用户层删掉（补丁里的 `unset`）。
 *
 * provider / model 用 `<input list>` + `<datalist>` 而不是 `<select>`：provider
 * 里有一类是休眠的（配了 apiKey 但没注册出模型），下拉里选不到；能打字才能填进去。
 *
 * @param props.client - git Remote 调用面。
 * @param props.settings - 当前生效的 AI 设置。
 * @param props.catalog - 模型目录。
 * @param props.onSaved - 保存成功后的回调（把新的生效值递回容器）。
 * @returns 表单。
 */
function AiSettingsForm({
  client,
  settings,
  catalog,
  showEnabled,
  onSaved,
}: {
  client: GitClientFace | undefined
  settings: GitCommitMessageSettings
  catalog: GitCommitMessageCatalog
  showEnabled: boolean
  onSaved: (next: GitCommitMessageSettings) => void
}): ReactNode {
  const [enabled, setEnabled] = useState(settings.enabled)
  const [provider, setProvider] = useState(settings.provider)
  const [model, setModel] = useState(settings.model)
  const [effort, setEffort] = useState(settings.reasoningEffort)
  const [prompt, setPrompt] = useState(settings.prompt)
  /** 单行「恢复默认」点过、保存时要**从用户层删掉**的键（不是写回默认值）。 */
  const [unsetKeys, setUnsetKeys] = useState<readonly GitCommitMessageSettingsKey[]>([])
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState<{ text: string; error: boolean }>()
  /** 当前 provider/model 上可选的推理等级（选中模型后单独问宿主）。 */
  const [reasoning, setReasoning] = useState<GitCommitMessageReasoning>()
  const [reasoningBusy, setReasoningBusy] = useState(false)

  // 设置从 host 刷新过（保存成功 / 重置）时，把草稿重新对齐到生效值。
  useEffect(() => {
    setEnabled(settings.enabled)
    setProvider(settings.provider)
    setModel(settings.model)
    setEffort(settings.reasoningEffort)
    setPrompt(settings.prompt)
    setUnsetKeys([])
  }, [settings])

  /**
   * 单行「恢复默认」：草稿回到部署默认，并记下保存时要删掉的用户键。
   *
   * 不在这里直接发写请求：面板是"改完点保存"的表单，单独一发会把别的草稿
   * 一起提交掉。键本来就不在用户层时什么也不做（删一个不存在的键没有意义）。
   *
   * @param key - 字段键。
   * @param fallback - 部署默认值。
   */
  const resetField = (key: GitCommitMessageSettingsKey, fallback: string): void => {
    if (key === 'provider') setProvider(fallback)
    else if (key === 'model') setModel(fallback)
    else if (key === 'reasoningEffort') setEffort(fallback)
    else setPrompt(fallback)
    if (settings.customizedKeys.includes(key)) setUnsetKeys((current) => (current.includes(key) ? current : [...current, key]))
  }

  /**
   * 用户又开始编辑某一项：撤销刚才的「恢复默认」意图。
   *
   * @param key - 字段键。
   */
  const cancelUnset = (key: GitCommitMessageSettingsKey): void => {
    setUnsetKeys((current) => current.filter((entry) => entry !== key))
  }

  /*
    推理等级：**只有 `resolveModelInfo(provider, model)` 知道**有哪些可选值，所以
    选中模型之后单独问一次宿主（不是塞进 catalog：给目录里每个模型都 resolve 一遍
    会让界面变慢）。250ms 防抖 + AbortController：用户还在敲模型名时，不要把每个
    前缀都查一遍；上一次查询在下次输入时就作废。
  */
  useEffect(() => {
    const trimmedProvider = provider.trim()
    const trimmedModel = model.trim()
    if (client === undefined || trimmedProvider === '' || trimmedModel === '') {
      setReasoning(undefined)
      setReasoningBusy(false)
      return
    }
    const controller = new AbortController()
    setReasoningBusy(true)
    const timer = setTimeout(() => {
      void client.git
        .commitMessageReasoning({ provider: trimmedProvider, model: trimmedModel }, controller.signal)
        .then(
          (result) => {
            if (controller.signal.aborted) return
            setReasoningBusy(false)
            setReasoning(result.ok ? result.value : { efforts: [], error: JSON.stringify(result.error) })
          },
          (cause: unknown) => {
            if (controller.signal.aborted) return
            setReasoningBusy(false)
            setReasoning({ efforts: [], error: String(cause) })
          },
        )
    }, 250)
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
  }, [client, provider, model])

  const save = async (patch: GitCommitMessageSettingsPatch): Promise<void> => {
    if (client === undefined) {
      setNote({ text: t('settings.remoteReady'), error: true })
      return
    }
    setBusy(true)
    setNote(undefined)
    try {
      const result = await client.git.saveCommitMessageSettings(patch)
      if (!result.ok) {
        setNote({ text: t('settings.saveFailed', { p1: JSON.stringify(result.error) }), error: true })
        return
      }
      onSaved(result.value)
      setNote({
        text: result.value.persistent ? t('settings.saved') : t('settings.savedStorageUnavailable'),
        error: false,
      })
    } catch (cause) {
      setNote({ text: t('settings.saveFailed2', { p1: String(cause) }), error: true })
    } finally {
      setBusy(false)
    }
  }

  // provider / model 必须成对（只填一个视为没填），提示词不能空 —— 这两条是
  // 保存前的**硬校验**，红色边框 + 红字说明，而不是等调用时才失败。
  const paired = (provider.trim() === '') === (model.trim() === '')
  const promptEmpty = prompt.trim() === ''
  // 等级是适配器自己的不透明 id：模型声明了可选值时，填了一个不在表里的值就是**必错**，
  // 提前标红比等调用时看适配器报错强。模型没声明（或还没查出来）时不拦 —— 允许手填。
  const knownEfforts = reasoning?.efforts ?? []
  const effortInvalid =
    effort.trim() !== '' && knownEfforts.length > 0 && !knownEfforts.some((item) => item.id === effort.trim())
  const invalid = !paired || promptEmpty || effortInvalid
  const dirty =
    (showEnabled && enabled !== settings.enabled) ||
    provider !== settings.provider ||
    model !== settings.model ||
    effort !== settings.reasoningEffort ||
    prompt !== settings.prompt ||
    unsetKeys.length > 0

  // 「已覆盖」看用户层有没有这个键，不看草稿值是否等于部署默认（spec 的判定）。
  const providerOverridden = settings.customizedKeys.includes('provider')
  const modelOverridden = settings.customizedKeys.includes('model')
  const effortOverridden = settings.customizedKeys.includes('reasoningEffort')
  const promptOverridden = settings.customizedKeys.includes('prompt')

  const active = catalog.providers.find((entry) => entry.id === provider.trim())
  const models = active === undefined ? catalog.providers.flatMap((entry) => entry.models) : active.models
  const routeText =
    provider.trim() === '' || model.trim() === ''
      ? t('settings.followModelSelected')
      : `${provider.trim()} / ${model.trim()}${
          effort.trim() === '' ? '' : t('settings.reasoningEffortSuffix', { p1: effort.trim() })
        }`

  const effortHint = ((): string => {
    if (provider.trim() === '' || model.trim() === '') {
      return t('settings.emptyEffortEffort')
    }
    if (reasoningBusy) return t('settings.readingEffortsModel')
    if (reasoning?.error !== undefined) return t('settings.couldReadModel', { p1: reasoning.error })
    if (knownEfforts.length === 0) {
      return t('settings.modelDeclaresSelectable')
    }
    const names = knownEfforts.map((item) => item.id).join(' / ')
    const fallback =
      reasoning?.defaultEffort === undefined
        ? t('settings.emptyUsesAdapter')
        : t('settings.emptyAdapterDefault', { p1: reasoning.defaultEffort })
    return t('settings.modelSupports', { p1: names, p2: fallback })
  })()

  return (
    <div className="dsh-git-ai-panel" data-git-ai-panel="ok">
      <style>{PANEL_CSS}</style>

      <div className="dsh-git-commit-section-head">
        <h4>{t('settings.aiCommitMessage')}</h4>
        <Tag tone="info">{t('settings.editableSavingApplies')}</Tag>
      </div>

      {showEnabled ? (
        <div className="dsh-git-commit-switch">
          <div className="dsh-git-commit-switch-main">
            <span className="dsh-git-label">{t('settings.aiCommitMessage2')}</span>
            <p className="dsh-git-hint">{t('settings.commitBoxShows')}</p>
          </div>
          <Switch
            checked={enabled}
            onChange={setEnabled}
            label={t('settings.aiCommitMessage2')}
            disabled={busy}
          />
        </div>
      ) : null}

      <Field
        id="dsh-git-ai-provider"
        label={t('settings.modelProvider')}
        overridden={providerOverridden}
        invalid={!paired}
        invalidLabel={t('settings.providerModelMust')}
        hint={t('settings.emptyFollowSession')}
        disabled={busy}
        onReset={() => resetField('provider', settings.configured.provider)}
      >
        <input
          id="dsh-git-ai-provider"
          className="dsh-git-input"
          list="dsh-git-ai-providers"
          value={provider}
          placeholder={t('settings.followSession')}
          disabled={busy}
          aria-invalid={!paired}
          data-ai-provider=""
          onChange={(event) => {
            cancelUnset('provider')
            setProvider(event.target.value)
          }}
        />
        <datalist id="dsh-git-ai-providers">
          {catalog.providers.map((entry) => (
            <option key={entry.id} value={entry.id}>
              {entry.name}
            </option>
          ))}
        </datalist>
      </Field>

      <Field
        id="dsh-git-ai-model"
        label={t('settings.model')}
        overridden={modelOverridden}
        invalid={!paired}
        invalidLabel={t('settings.providerModelMust2')}
        hint={t('settings.canTypeId')}
        disabled={busy}
        onReset={() => resetField('model', settings.configured.model)}
      >
        <input
          id="dsh-git-ai-model"
          className="dsh-git-input"
          list="dsh-git-ai-models"
          value={model}
          placeholder={t('settings.followSession2')}
          disabled={busy}
          aria-invalid={!paired}
          data-ai-model=""
          onChange={(event) => {
            cancelUnset('model')
            setModel(event.target.value)
          }}
        />
        <datalist id="dsh-git-ai-models">
          {models.map((entry) => (
            <option key={entry.id} value={entry.id}>
              {entry.name}
            </option>
          ))}
        </datalist>
      </Field>

      <Field
        id="dsh-git-ai-effort"
        label={t('settings.reasoningEffort')}
        overridden={effortOverridden}
        invalid={effortInvalid}
        invalidLabel={t('settings.modelHasSuch')}
        hint={effortHint}
        disabled={busy}
        onReset={() => resetField('reasoningEffort', settings.configured.reasoningEffort)}
      >
        <input
          id="dsh-git-ai-effort"
          className="dsh-git-input"
          list="dsh-git-ai-efforts"
          value={effort}
          placeholder={t('settings.adapterDefault')}
          disabled={busy}
          aria-invalid={effortInvalid}
          data-ai-effort=""
          onChange={(event) => {
            cancelUnset('reasoningEffort')
            setEffort(event.target.value)
          }}
        />
        <datalist id="dsh-git-ai-efforts">
          {knownEfforts.map((item) => (
            <option key={item.id} value={item.id}>
              {item.name}
            </option>
          ))}
        </datalist>
      </Field>

      <Field
        id="dsh-git-ai-prompt"
        label={t('settings.prompt')}
        overridden={promptOverridden}
        invalid={promptEmpty}
        invalidLabel={t('settings.promptCannotEmpty')}
        hint={t('settings.placeholdersPatchPer')}
        disabled={busy}
        onReset={() => resetField('prompt', settings.configured.prompt)}
      >
        <textarea
          id="dsh-git-ai-prompt"
          className="dsh-git-textarea"
          value={prompt}
          disabled={busy}
          aria-invalid={promptEmpty}
          data-ai-prompt=""
          onChange={(event) => {
            cancelUnset('prompt')
            setPrompt(event.target.value)
          }}
        />
      </Field>

      <div className="dsh-git-note">
        {t('settings.effectiveRoute')}
        {routeText}
        {provider.trim() !== '' && model.trim() !== '' && active === undefined
          ? t('settings.providerHasAvailable')
          : ''}
      </div>

      <div className="dsh-git-footer">
        <Button
          variant="primary"
          size="md"
          disabled={busy || !dirty || invalid}
          data-ai-save=""
          onClick={() => {
            const patch: { -readonly [K in keyof GitCommitMessageSettingsPatch]: GitCommitMessageSettingsPatch[K] } = {
              ...commitMessagePatchOf({ provider, model, reasoningEffort: effort, prompt }),
              ...(showEnabled ? { enabled } : {}),
            }
            // 「恢复默认」过的键不能同时出现在字段补丁里（那会把它又写回用户层）。
            for (const key of unsetKeys) delete patch[key]
            void save(unsetKeys.length === 0 ? patch : { ...patch, unset: unsetKeys })
          }}
        >
          {t('settings.save')}
        </Button>
        <Button
          variant="ghost"
          size="md"
          disabled={busy}
          onClick={() => {
            void save({ reset: true })
          }}
        >
          {t('settings.resetEverything')}
        </Button>
        <span className={note?.error === true ? 'dsh-git-status is-error' : 'dsh-git-status'}>
          {note?.text ?? (dirty ? t('settings.unsavedChanges') : '')}
        </span>
      </div>

      <div className="dsh-git-meta">
        <Tag tone={settings.customized ? 'info' : 'outline'}>
          {settings.customized ? t('settings.usingSavedSettings') : t('settings.usingDeploymentDefaults')}
        </Tag>
        <Tag tone={settings.persistent ? 'neutral' : 'warning'}>
          {settings.persistent ? t('settings.persistedSurvivesRestart') : t('settings.storageUnavailableLost')}
        </Tag>
        <Tag tone={settings.available ? 'success' : 'danger'}>
          {settings.available ? t('settings.modelServiceMounted') : t('settings.hostHasModel')}
        </Tag>
        {catalog.error === undefined ? null : <Tag tone="warning">{catalog.error}</Tag>}
      </div>
    </div>
  )
}
