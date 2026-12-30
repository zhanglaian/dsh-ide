/**
 * 工作台里的「选择目录」请求：统一走平台的应用内目录浏览器（`directory.browser.web`）。
 *
 * 远端 / 反代部署下宿主只组合了 browse 能力：`remote.directoryPicker.pick()` 会直接
 * 报 `needs the native capability`。平台已把可用的目录对话框注册成可复用 Factory，
 * 这里只保存一次选择请求；挂在 `shell.overlay` 的宿主用 `renderFactorySlot` 打开它，
 * 确认后把绝对路径交回发起方。设置面板不直接碰平台组件或远端协议。
 */
import { useSyncExternalStore, type ReactNode } from 'react'
import type { RenderFactorySlot } from '@deepseek-ai/dsh-client-ui-slots'

/** 一次目录选择请求。 */
export interface DirectoryPickRequest {
  /** 用户确认目录后的回调（绝对路径）。 */
  readonly apply: (path: string) => void
  /** 对话框上报错误时的回调。 */
  readonly onError?: (message: string) => void
}

let pending: DirectoryPickRequest | undefined
const listeners = new Set<() => void>()

function emit(): void {
  for (const listener of [...listeners]) listener()
}

function settle(next: DirectoryPickRequest | undefined): void {
  pending = next
  emit()
}

/** 订阅请求变化（`useSyncExternalStore`）。 */
export function subscribeDirectoryPick(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** 当前请求快照；稳定引用，只有 open / settle 时变化。 */
export function directoryPickSnapshot(): DirectoryPickRequest | undefined {
  return pending
}

/**
 * 发起一次目录选择。已有对话框打开时不叠加第二个，返回 false。
 * @param request - 确认 / 失败回调。
 * @returns 是否成功发起。
 */
export function requestDirectoryPick(request: DirectoryPickRequest): boolean {
  if (pending !== undefined) return false
  settle(request)
  return true
}

/**
 * `shell.overlay` 常驻宿主：用平台的应用内目录浏览器处理请求；没有请求时返回 null。
 * @param props - 槽渲染器注入的 `renderFactorySlot`。
 * @returns 平台目录对话框或 null。
 */
export function DirectoryPickerOverlayHost(props: { readonly renderFactorySlot?: RenderFactorySlot }): ReactNode {
  const request = useSyncExternalStore(subscribeDirectoryPick, directoryPickSnapshot, directoryPickSnapshot)
  const render = props.renderFactorySlot as unknown as ((name: string, input: Readonly<Record<string, unknown>>, options: { readonly fallback: null }) => ReactNode) | undefined
  if (request === undefined || typeof render !== 'function') return null
  return render(
    'directory.browser.web',
    {
      open: true,
      busy: false,
      onPicked: (path: string) => {
        if (pending !== request) return
        settle(undefined)
        request.apply(path)
      },
      onCancel: () => {
        if (pending === request) settle(undefined)
      },
      onError: (message: string) => {
        if (pending !== request) return
        settle(undefined)
        request.onError?.(message)
      },
    },
    { fallback: null },
  )
}
