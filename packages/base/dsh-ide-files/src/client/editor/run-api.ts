import { useSyncExternalStore } from 'react'
import type { RunAnchorMark } from '@zhangzhian/dsh-ide-shared/run-anchor'

/**
 * 文件编辑器与 runs 插件的**运行服务**之间的运行时桥（gutter ▶）。
 *
 * 两个包是独立 bundle，不能互相 import；runs 在根上下文
 * `provide('devtoolsRun', api)`，这里用动态 `inject` 接住。没装 runs 时
 * api 是 undefined，编辑器完全不受影响（gutter 不出现）。
 *
 * 结构类型照抄 `debug-api.ts` 的做法：只声明我们真正用到的方法。
 */

/** 编辑器点 ▶ 时告诉宿主的锚点（**只有位置，没有命令**）。 */
export interface EditorRunAnchor {
  /** 宿主按它找对应的运行锚点 provider（开放字符串，基础包不认识具体语言）。 */
  readonly kind: string
  /** 插件自定义的锚点事实（如主类全名；宿主要拿磁盘文件核对一遍）。 */
  readonly mainClass?: string
  /** 插件自定义的锚点事实（如 package.json 脚本名）。 */
  readonly script?: string
}

/** gutter 上的一条运行锚点（由 runs 插件汇总各客户端 detector 得出）。 */
export type EditorRunMark = RunAnchorMark

/** 点 ▶ 的结果。 */
export interface EditorRunOutcome {
  readonly ok: boolean
  readonly reason?: string
  /**
   * 失败尝试被路由到的底部工具窗（run-failure-and-diagnostics 票 01）。
   *
   * 有值时说明**完整失败信息已经在那边**（页签 / 失败条 / 控制台）：编辑器只弹
   * 一句短提示，不再把宿主的长 `reason`（编译输出尾）塞进提示条。
   */
  readonly windowId?: string
}

/** runs 提供的运行面。 */
export interface EditorRunApi {
  /**
   * 这个文件在当前编辑器文本下的运行锚点。
   *
   * 由各语言 / 运行时 / 框架插件注册的 detector 给出；基础编辑器只渲染结果，
   * 不再内置任何具体语言的锚点判定。旧版 runs 没有这个成员 → 编辑器不画 ▶
   * （降级，不崩）。
   */
  anchors?(sessionId: string, path: string, text: string): readonly RunAnchorMark[]
  /**
   * 这个文件里**已经建过配置**的锚点行号（1-based）。
   *
   * gutter 据此把图标画成"已配置"的样子。同步方法：编辑器每次键盘输入后都会
   * 问一次，走异步会让图标闪一下。
   */
  configuredLines(sessionId: string, path: string): readonly number[]
  /**
   * 点 ▶：建配置（同锚点复用）并启动。
   *
   * 失败要**说出来**：返回 `ok: false` + 原因，编辑器用它弹一条提示。
   */
  run(sessionId: string, path: string, anchor: EditorRunAnchor): Promise<EditorRunOutcome>
  /** 配置变了（新建 / 删除 / 迁移）→ 让 gutter 重画。 */
  subscribe(sessionId: string, listener: () => void): () => void
}

let current: EditorRunApi | undefined
const listeners = new Set<() => void>()

/**
 * 安装 / 卸载（由 `client/index.tsx` 动态 inject 调用）。
 * @param next - 服务；undefined = 卸载。
 */
export function setEditorRunApi(next: EditorRunApi | undefined): void {
  current = next
  for (const listener of [...listeners]) listener()
}

/**
 * 当前服务。
 * @returns 服务或 undefined（runs 没装 / 已卸载）。
 */
export function getEditorRunApi(): EditorRunApi | undefined {
  return current
}

/**
 * 订阅服务出现 / 消失（React 用）。
 * @param listener - 回调。
 * @returns 退订函数。
 */
export function subscribeEditorRunApi(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/**
 * React 绑定：拿到当前运行面（可能还没出现）。
 * @returns 服务或 undefined。
 */
export function useEditorRunApi(): EditorRunApi | undefined {
  return useSyncExternalStore(subscribeEditorRunApi, getEditorRunApi, getEditorRunApi)
}
