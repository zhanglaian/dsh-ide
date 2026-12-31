/**
 * 「选择 Git 目录」请求 + 常驻的 `shell.overlay` 宿主。
 *
 * 平台在远端 / 反代部署下只有应用内目录浏览器（`directory.browser.web`），
 * `remote.directoryPicker.pick()` 会直接报 `needs the native capability`。
 * 这里和 dsh-ide-workbench 的目录选择采用同一套做法：保存一次请求，
 * 由挂在 `shell.overlay` 的宿主用 `renderFactorySlot` 打开官方浏览器，
 * 确认后把绝对路径交回发起方。不直接 import 平台组件，也不碰远端协议。
 */
import { useSyncExternalStore, type ReactNode } from 'react'
import type { RenderFactorySlot } from '@deepseek-ai/dsh-client-ui-slots'

/** 一次目录选择请求。 */
export interface GitDirectoryPickRequest {
  /** 用户确认目录后的回调（绝对路径）。 */
  readonly apply: (path: string) => void
  /** 对话框上报错误时的回调。 */
  readonly onError?: (message: string) => void
}

let pending: GitDirectoryPickRequest | undefined
const listeners = new Set<() => void>()

function emit(): void {
  for (const listener of [...listeners]) listener()
}

function settle(next: GitDirectoryPickRequest | undefined): void {
  pending = next
  emit()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

function snapshot(): GitDirectoryPickRequest | undefined {
  return pending
}

/**
 * 发起一次目录选择。已有对话框打开时不叠加第二个，返回 false。
 * @param request - 确认 / 失败回调。
 * @returns 是否成功发起。
 */
export function requestGitDirectoryPick(request: GitDirectoryPickRequest): boolean {
  if (pending !== undefined) return false
  settle(request)
  return true
}

/**
 * `shell.overlay` 常驻宿主：用平台的应用内目录浏览器处理请求；没有请求时返回 null。
 * @param props - 槽渲染器注入的 `renderFactorySlot`。
 * @returns 平台目录对话框或 null。
 */
export function GitDirectoryPickerOverlayHost(props: {
  readonly renderFactorySlot?: RenderFactorySlot
}): ReactNode {
  const request = useSyncExternalStore(subscribe, snapshot, snapshot)
  const render = props.renderFactorySlot as unknown as
    | ((
        name: string,
        input: Readonly<Record<string, unknown>>,
        options: { readonly fallback: null },
      ) => ReactNode)
    | undefined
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
