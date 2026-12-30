/**
 * Office（Word / Excel / PowerPoint）预览：**借平台的转换器，画在我们自己的内容区**。
 *
 * ## 为什么不直接 `openResource` 交给右栏
 *
 * 第一版就是这么做的（复用 Git 面板那条路：`sidebarRight.openResource(...)`），
 * 结果被用户当场否掉：
 *
 * > "为什么是在侧边栏打开，不是中间吗"
 * > "并且现在有个很严重问题，侧边栏打开，为什么要开一个分页。"
 *
 * 平台那套文档预览（`@deepseek-ai/dsh-client-ui-sidebar-documentpreview`）只注册成
 * **右栏的页签类型**，没有"内容区"的入口 —— 想让它出在中间，就只能自己画。
 *
 * ## 那"自己画"划到哪条线
 *
 * 划线的方式是：**转换归平台，渲染归浏览器**。
 *
 * - **转换**：平台的 `remote.officeToPdf.render(sessionId, path, 'foreground', signal)`
 *   是个独立 Remote，宿主用本机 LibreOffice 转 PDF，还带缓存、队列、缺失字体和
 *   版本校验。我们一行转换逻辑都不重写。
 * - **渲染**：拿到的是 PDF 字节，交给**浏览器自带的 PDF 阅读器**
 *   （`<iframe src=blob:…>`）—— 和 `MediaPreview` 对 `.pdf` 的做法完全一样。
 *
 * ## 返回值是 **Result 信封**，不是裸对象
 *
 * 这条踩过：第一版按 `z.object({ data })` 的 schema 直接读 `result.data`，
 * 屏幕上就是 `devtools-files/office-empty-result`。实际形状是
 * `{ ok: true, value: { data, missingFonts, … } }` / `{ ok: false, error: { code, details } }`
 * （平台自己的预览也是先判 `result.ok`）。
 *
 * ## 依赖拿不到时（"不算错"的那一半）
 *
 * `remote.officeToPdf` 是**可选**读取（`ctx.get()`）：
 *
 * - 平台没装转换器 → 抛 {@link OFFICE_PROVIDER_UNAVAILABLE}，界面给出
 *   "用平台预览打开"的退路（右栏那套）；
 * - 转换失败 → 抛 {@link OfficeConversionError}，带宿主的 `reason`
 *   （`invalid-document` / `timeout` / `busy` …），由界面翻译成人话。
 *
 * ⚠️ 为什么不用 `ctx.inject(['remote.officeToPdf'])`：inject 少一个服务，**整个回调
 * 不执行**，后面的页签注册全部不跑，界面上只会表现为"这个插件没生效"（这条踩坑
 * 记录在 `index.tsx` 里）。
 */
import { fileAddressFor } from '../tabs/resource.js'

/** 转换成功时的值。 */
export interface OfficeRenderValue {
  /** PDF 字节（原生 `Uint8Array`）。 */
  readonly data: Uint8Array
  /** 转换时缺的字体名。 */
  readonly missingFonts?: readonly string[]
}

/** 宿主的失败原因（`document-render/failed` 的 `details.reason`）。 */
export type OfficeFailureReason =
  | 'input-too-large'
  | 'output-too-large'
  | 'invalid-document'
  | 'unsupported-format'
  | 'timeout'
  | 'unavailable'
  | 'busy'
  | 'source-changed'
  | (string & {})

/** `render` 的 Result 信封。 */
export type OfficeRenderOutcome =
  | { readonly ok: true; readonly value: OfficeRenderValue }
  | {
      readonly ok: false
      readonly error: { readonly code: string; readonly details?: { readonly reason?: OfficeFailureReason } }
    }

/** 平台转换服务的客户端面（`dsh-office-to-pdf` 的 `typert.remote-client`）。 */
export interface OfficeToPdfFace {
  /**
   * 把一个 Office 文件转成 PDF。
   *
   * @param sessionId - 会话 id（宿主按它的工作区根解析路径与权限）。
   * @param path - 工作区相对路径。
   * @param priority - `foreground` = 用户正在等这一次（不要排到后台队列后面）。
   * @param signal - 取消信号（换文件 / 关页签时中止，别让 LibreOffice 白跑）。
   * @returns Result 信封。
   */
  render(
    sessionId: string,
    path: string,
    priority: 'foreground' | 'background',
    signal?: AbortSignal,
  ): Promise<OfficeRenderOutcome>
}

/** 右栏控制器的最小形状（只给"退路"用）。 */
export interface SidebarOpener {
  /**
   * 在右栏打开一个资源地址。
   *
   * @param address - `dsh-resource://file/…`。
   */
  openResource(address: string): void
}

/** 能按名字取服务的最小上下文形状（cordis 的 `ctx.get`）。 */
export interface ServiceLookup {
  /**
   * 取一个可选服务。
   *
   * @param name - 服务名。
   * @returns 服务实例；没装时为 `undefined`。
   */
  get(name: string): unknown
}

/** 转换结果（本模块对外的形状）。 */
export interface OfficePdf {
  /** PDF 字节。 */
  readonly data: Uint8Array
  /** 转换时缺的字体（空数组 = 没缺）。 */
  readonly missingFonts: readonly string[]
}

/** 平台没装转换服务时抛的标记串（界面据此给退路，而不是当失败）。 */
export const OFFICE_PROVIDER_UNAVAILABLE = 'devtools-files/office-provider-unavailable'

/**
 * 转换失败（宿主讲得出原因的那一类）。
 *
 * 单独一个类是为了让界面按 `reason` 出人话，而不是把宿主的
 * `document-render/failed` 原样甩到屏幕上。
 */
export class OfficeConversionError extends Error {
  /** 宿主的 `details.reason`；拿不到时是 `undefined`。 */
  readonly reason: OfficeFailureReason | undefined

  /**
   * @param reason - 宿主给的原因。
   * @param code - 宿主给的错误码（`document-render/failed` 等）。
   */
  constructor(reason: OfficeFailureReason | undefined, code: string) {
    super(`Office conversion failed: ${reason ?? code}`)
    this.name = 'OfficeConversionError'
    this.reason = reason
  }
}

let lookup: ServiceLookup | undefined
let sidebar: SidebarOpener | undefined

/**
 * 装上两个入口（`index.tsx` 在 apply() 里调一次）。
 *
 * @param input.lookup - 客户端作用域（`get('remote.officeToPdf')` 用）。
 * @param input.sidebar - `ctx.sidebarRight`（只给退路按钮用）。
 */
export function installOfficePreview(input: {
  lookup?: ServiceLookup | undefined
  sidebar?: SidebarOpener | undefined
}): void {
  lookup = input.lookup
  sidebar = input.sidebar
}

/**
 * 清掉两个入口（插件卸载时）。
 *
 * 插件热更新后旧作用域会被销毁，再往里写只会在一个死人身上留状态。
 */
export function uninstallOfficePreview(): void {
  lookup = undefined
  sidebar = undefined
}

/**
 * 把一个 Office 文件转成 PDF 字节（宿主侧 LibreOffice）。
 *
 * @param sessionId - 会话 id。
 * @param path - 工作区相对路径。
 * @param signal - 取消信号。
 * @returns PDF 字节与缺失字体。
 * @throws 平台没装转换服务时抛 {@link OFFICE_PROVIDER_UNAVAILABLE}；
 *   转换失败时抛 {@link OfficeConversionError}（带宿主原因）。
 */
export async function renderOfficePdf(
  sessionId: string,
  path: string,
  signal?: AbortSignal,
): Promise<OfficePdf> {
  const face = lookup?.get('remote.officeToPdf') as OfficeToPdfFace | undefined
  if (face === undefined || typeof face.render !== 'function') {
    throw new Error(OFFICE_PROVIDER_UNAVAILABLE)
  }
  const outcome = await face.render(sessionId, path, 'foreground', signal)
  if (!outcome.ok) {
    throw new OfficeConversionError(outcome.error.details?.reason, outcome.error.code)
  }
  const data = asBytes(outcome.value?.data)
  if (data === undefined || data.byteLength === 0) {
    throw new OfficeConversionError(undefined, 'devtools-files/office-empty-result')
  }
  return { data, missingFonts: outcome.value.missingFonts ?? [] }
}

/**
 * 退路：让**平台自己的预览**在右栏打开它。
 *
 * 只在转换服务不可用时用（界面上是一个明确的按钮）。**不带** `preferNewPane` ——
 * 用户实拍否掉了"为了看一个文件把右栏劈成两半"：那样文件树会被挤到左边一半，
 * 关的时候还得关两次。
 *
 * @param sessionId - 会话 id。
 * @param path - 工作区相对路径。
 * @param root - 会话工作区根（绝对路径；缺失时资源页也会打不开）。
 * @returns 真的发出去了为 `true`。
 */
export function openInPlatformPreview(sessionId: string, path: string, root: string): boolean {
  if (sidebar === undefined) return false
  try {
    sidebar.openResource(fileAddressFor(sessionId, root, path))
    return true
  } catch {
    // 地址没人认领时平台会抛（"wiring mistake"）—— 对我们就是"这条路走不通"。
    return false
  }
}

/**
 * 把"字节状的东西"收成 `Uint8Array`。
 *
 * 为什么不用 `instanceof Uint8Array`：字节是**跨 realm 传过来的**（Connection 解出来
 * 的视图可能来自另一个 realm），`instanceof` 在那种情况下为 `false`，于是明明拿到了
 * 几 MB 的 PDF，却被判成"空结果"。`ArrayBuffer.isView` 是跨 realm 安全的。
 *
 * @param value - 候选项（`Uint8Array` / `ArrayBuffer` / 任意视图 / 数字数组）。
 * @returns 字节；认不出来时 `undefined`。
 */
function asBytes(value: unknown): Uint8Array | undefined {
  if (value instanceof Uint8Array) return value
  if (value instanceof ArrayBuffer) return new Uint8Array(value)
  if (ArrayBuffer.isView(value)) {
    const view = value as ArrayBufferView
    return new Uint8Array(view.buffer, view.byteOffset, view.byteLength)
  }
  if (Array.isArray(value)) return Uint8Array.from(value as number[])
  return undefined
}
