/**
 * 运行模板声明 → 客户端可渲染的编辑视图。
 *
 * 这里是唯一知道“标准字段长什么样”的地方：插件只声明能力与模板专属字段，
 * 核心补公共字段、工具链、兜底 / 热更新策略。客户端拿到的是纯数据，不认识
 * 任何模板 id；没有显式声明工具链的模板不会得到 JDK 字段。
 */
import type { RunTypeRegistration } from '../domain/contracts.js'
import type {
  RunConfigEditorFieldDeclaration,
  RunConfigEditorText,
  RunConfigEditorView,
  RunConfigFieldControl,
  RunConfigFieldOption,
  RunConfigFieldView,
  RunTypeView,
} from './contract.js'

/** 中英双语文本；其它语言由 LocaleRuntime 回退到英文。 */
function text(zh: string, en: string): RunConfigEditorText {
  return { zh, en }
}

type StandardFieldId = 'command' | 'programArgs' | 'vmArgs' | 'port'

const STANDARD_FIELDS: Readonly<Record<StandardFieldId, Omit<RunConfigFieldView, 'id'>>> = {
  command: {
    binding: { source: 'config', key: 'argv' },
    control: 'tokens',
    section: 'basic',
    order: 20,
    label: text('命令', 'Command'),
    placeholder: text('例如 pnpm run dev', 'For example: pnpm run dev'),
  },
  programArgs: {
    binding: { source: 'config', key: 'programArgs' },
    control: 'tokens',
    section: 'advanced',
    order: 30,
    label: text('程序参数', 'Program arguments'),
    placeholder: text('例如 --port 5173', 'For example: --port 5173'),
  },
  vmArgs: {
    binding: { source: 'config', key: 'vmArgs' },
    control: 'tokens',
    section: 'advanced',
    order: 32,
    label: text('JVM 参数', 'JVM arguments'),
    placeholder: text('例如 -Xmx1g', 'For example: -Xmx1g'),
  },
  port: {
    binding: { source: 'config', key: 'port' },
    control: 'portPolicy',
    section: 'advanced',
    order: 90,
    label: text('端口', 'Port'),
  },
}

const CORE_OWNED_IDS = new Set(['name', 'cwd', 'env', 'toolchain', 'launchMode', 'devStrategy', 'autoHotReload'])
/** 自定义 option 字段可用的控件（导出供契约测试断言词表）。 */
export const OPTION_FIELD_CONTROLS: ReadonlySet<RunConfigFieldControl> = new Set(['text', 'textarea', 'tokens', 'select', 'toggle', 'number'])

/** 宿主投影需要的额外事实。 */
export interface RunEditorProjectionContext {
  /** dev loop / dev via 解析后的能力（launchRunTypes 已算过同一份）。 */
  readonly devCapable: boolean
  /** ToolchainSpec 的 display label；缺省用 kind 原值，绝不猜成 JDK。 */
  readonly toolchainLabel?: string
}

/**
 * 把模板声明投影成编辑视图。
 * @param runType - 已注册的运行模板。
 * @param context - 能力与工具链显示名。
 * @returns 可直接序列化给客户端的视图。
 */
export function runEditorViewOf(runType: RunTypeRegistration, context: RunEditorProjectionContext): RunConfigEditorView {
  const fields: RunConfigFieldView[] = [
    {
      id: 'name',
      binding: { source: 'config', key: 'name' },
      control: 'text',
      section: 'basic',
      order: 10,
      label: text('名称', 'Name'),
      placeholder: text('例如：启动本地开发服务', 'For example: Start local development server'),
    },
    {
      id: 'cwd',
      binding: { source: 'config', key: 'cwd' },
      control: 'text',
      section: 'basic',
      order: 30,
      label: text('工作目录', 'Working directory'),
      placeholder: text('留空使用工作区根目录', 'Leave empty for the workspace root'),
    },
  ]

  let customOrder = 40
  for (const declaration of runType.configEditor?.fields ?? []) fields.push(...projectDeclaredField(declaration, () => customOrder++))

  const toolchainKind = runType.toolchainKind?.trim() ?? ''
  const toolchainLabel = context.toolchainLabel?.trim() || toolchainKind
  if (toolchainKind !== '') {
    fields.push({
      id: 'toolchain',
      binding: { source: 'config', key: 'toolchain' },
      control: 'toolchain',
      section: 'advanced',
      order: 10,
      label: text(`${toolchainLabel} 运行时`, `${toolchainLabel} runtime`),
    })
  }

  if (runType.fallback !== undefined) {
    const via = runType.fallback.via
    fields.push({
      id: 'launchMode',
      binding: { source: 'config', key: 'fallback' },
      control: 'select',
      section: 'advanced',
      order: 12,
      label: text('启动方式', 'Launch mode'),
      hint: text('默认方式使用模板推荐启动路径；兜底改用构建工具目标。', 'Default uses the template’s recommended path; fallback uses the build-tool goal.'),
      options: [
        { value: 'default', label: text('默认启动', 'Default launch') },
        { value: 'fallback', label: text(`${via} 兜底`, `${via} fallback`) },
      ],
    })
  }

  if (context.devCapable) {
    fields.push({
      id: 'autoHotReload',
      binding: { source: 'config', key: 'autoHotReload' },
      control: 'toggle',
      section: 'advanced',
      order: 13,
      label: text('启动后自动开启热更新', 'Enable hot reload automatically on start'),
      hint: text(
        '仅对支持热更新的配置生效（当前为 Java/Maven）。启动成功后自动挂载 JDI 与编译监听，不重启进程；自动挂载失败不阻断启动，可再手动开启。',
        'Applies to configurations with hot reload support (currently Java/Maven). After launch, JDI and the compile watcher are attached without restarting the process; an attach failure does not block the run and can be retried manually.',
      ),
      when: { fallbackSelected: false },
    })
    fields.push({
      id: 'devStrategy',
      binding: { source: 'config', key: 'devStrategy' },
      control: 'select',
      section: 'advanced',
      order: 14,
      label: text('热更新策略', 'Reload strategy'),
      when: { fallbackSelected: false },
      options: [
        { value: '', label: text('自动', 'Automatic') },
        { value: 'jbr', label: text('JBR 增强重定义', 'JBR enhanced redefinition') },
        { value: 'jrebel', label: text('JRebel agent', 'JRebel agent') },
      ],
    })
  }

  fields.push({
    id: 'env',
    binding: { source: 'config', key: 'env' },
    control: 'keyValue',
    section: 'advanced',
    order: 80,
    label: text('环境变量', 'Environment variables'),
  })

  const sectionRank = (section: RunConfigFieldView['section']): number => (section === 'basic' ? 0 : 1)
  const ordered = fields
    .map((field, index) => ({ field, index }))
    .sort((left, right) => {
      const bySection = sectionRank(left.field.section) - sectionRank(right.field.section)
      if (bySection !== 0) return bySection
      const byOrder = left.field.order - right.field.order
      return byOrder !== 0 ? byOrder : left.index - right.index
    })
    .map((entry) => entry.field)

  return {
    version: 1,
    fields: ordered,
    ...(toolchainKind === '' ? {} : { toolchain: { kind: toolchainKind, label: toolchainLabel } }),
  }
}

/**
 * 一个模板声明字段 → 视图字段。核心拥有的字段忽略；非法自定义字段跳过。
 * @param declaration - 插件声明。
 * @param nextCustomOrder - 自定义字段的稳定默认顺序。
 * @returns 0 或 1 个字段。
 */
function projectDeclaredField(
  declaration: RunConfigEditorFieldDeclaration,
  nextCustomOrder: () => number,
): readonly RunConfigFieldView[] {
  const id = declaration.id.trim()
  if (id === '' || CORE_OWNED_IDS.has(id)) return []
  const overrides = {
    ...(declaration.section === undefined ? {} : { section: declaration.section }),
    ...(declaration.order === undefined ? {} : { order: declaration.order }),
    ...(declaration.label === undefined ? {} : { label: declaration.label }),
    ...(declaration.hint === undefined ? {} : { hint: declaration.hint }),
    ...(declaration.placeholder === undefined ? {} : { placeholder: declaration.placeholder }),
    ...(declaration.when === undefined ? {} : { when: declaration.when }),
  }
  if (Object.hasOwn(STANDARD_FIELDS, id)) {
    const base = STANDARD_FIELDS[id as StandardFieldId]
    return [{ ...base, ...overrides, id }]
  }
  const control = declaration.control
  const binding = declaration.binding
  if (control === undefined || !OPTION_FIELD_CONTROLS.has(control)) return []
  if (binding?.source !== 'option' || binding.key.trim() === '') return []
  const options = normalizeOptions(declaration.options, control)
  if (control === 'select' && options.length === 0) return []
  return [
    {
      id,
      binding: { source: 'option', key: binding.key },
      control,
      section: declaration.section ?? 'advanced',
      order: declaration.order ?? nextCustomOrder(),
      label: declaration.label ?? id,
      ...(declaration.hint === undefined ? {} : { hint: declaration.hint }),
      ...(declaration.placeholder === undefined ? {} : { placeholder: declaration.placeholder }),
      ...(options.length === 0 ? {} : { options }),
      ...(declaration.when === undefined ? {} : { when: declaration.when }),
    },
  ]
}

/**
 * 自定义下拉的选项必须是唯一、非空的标量值。
 * @param options - 声明选项。
 * @param control - 控件种类；非 select 不使用选项。
 * @returns 规范化后的选项。
 */
function normalizeOptions(
  options: readonly RunConfigFieldOption[] | undefined,
  control: RunConfigFieldControl,
): readonly RunConfigFieldOption[] {
  if (control !== 'select' || options === undefined) return []
  const seen = new Set<string>()
  const out: RunConfigFieldOption[] = []
  for (const option of options) {
    if (seen.has(option.value)) continue
    seen.add(option.value)
    out.push(option)
  }
  return out
}

/**
 * 宿主把注册表投影成客户端视图：保留旧字段，追加显式编辑视图。
 * @param runType - 模板登记。
 * @param context - 能力与工具链显示名。
 * @returns 客户端视图。
 */
export function runTypeViewOf(runType: RunTypeRegistration, context: RunEditorProjectionContext): RunTypeView {
  const fallbackVia = runType.fallback?.via
  return {
    id: runType.id,
    label: runType.label,
    via: runType.via,
    ...(runType.toolchainKind === undefined ? {} : { toolchainKind: runType.toolchainKind }),
    ...(fallbackVia === undefined ? {} : { fallbackVia }),
    devCapable: context.devCapable,
    editor: runEditorViewOf(runType, context),
  }
}
