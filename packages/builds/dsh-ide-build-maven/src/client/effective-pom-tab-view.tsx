/**
 * Effective POM 只读页签的**正文与标题**（devtools-ux-pass 票 02）。
 *
 * 页签类型 / 打开动作 / 纯函数在 `effective-pom-tab.ts`（可被 `node --test` 直接跑）；
 * 这里只有 React 组件，因为正文自己用既有 `mavenEffectivePom` 端点拉文本：
 *
 * - 打开页签时**先不拉**（菜单点击不该等一次 Maven 启动）；
 * - 正文挂载后按导航参数里的 `moduleDir` 拉一次，loading → ready / error；
 * - 页签恢复（重新打开会话）时 params 还在，正文会自己重新拉一次 —— 不需要把
 *   512KB 正文塞进持久化布局，也没有跨页签的模块级缓存要清理。
 *
 * 只读：正文只渲染平台 `CodeBlock`（shiki 高亮 + 行号 + 复制），**没有输入控件**。
 */
import { useEffect, useState, type ReactNode } from 'react'
// 纯类型导入：拉进 `sidebar.right.pane.tab` 的槽声明（`useTabInfo` 与 props 类型都靠它）。
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type { InjectFace, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import { CodeBlock } from '@deepseek-ai/dsh-client-ui-primitives'
import {
  EFFECTIVE_POM_LANGUAGE,
  moduleDirOfEffectivePomParams,
  effectivePomTabTitle,
} from './effective-pom-tab.js'
import { t, tShared } from './locale/index.js'
import { mavenClient } from './remote.js'

/** 正文状态机（拉取一次；没有「重试」按钮 —— 关掉页签重开就是重试）。 */
type EffectivePomBodyState =
  | { readonly kind: 'loading' }
  | { readonly kind: 'ready'; readonly text: string }
  | { readonly kind: 'error'; readonly message: string }

/** 正文的注入面：页签槽是 session 作用域，`sessionId` 由注册时的 inject 带入。 */
interface EffectivePomTabInjected {
  readonly sessionId: string
}

/** 正文组件 props：槽运行时 props + 注册方注入面。 */
export type EffectivePomTabBodyProps = PropsRuntime<'sidebar.right.pane.tab'> &
  InjectFace<EffectivePomTabInjected>

/**
 * Effective POM 页签正文（只读）。
 * @param props - 槽运行时 props（`useTabInfo`）+ 注入的 `sessionId`。
 * @returns 加载中 / 可读错误 / XML 只读代码块。
 */
export function EffectivePomTabBody(props: EffectivePomTabBodyProps): ReactNode {
  const { useTabInfo, sessionId } = props
  const { tab } = useTabInfo()
  const moduleDir = moduleDirOfEffectivePomParams(tab.navigation.params) ?? ''
  const [state, setState] = useState<EffectivePomBodyState>({ kind: 'loading' })

  useEffect(() => {
    const client = mavenClient()
    if (client === undefined) {
      setState({ kind: 'error', message: t('panel.clientConnectedHost') })
      return
    }
    // 页签关了 / 切了模块：晚到的应答丢掉（页签正文可以重新挂载）。
    let live = true
    setState({ kind: 'loading' })
    void client.devtoolsMaven.mavenEffectivePom(sessionId, moduleDir).then(
      (result) => {
        if (!live) return
        if (!result.ok) {
          setState({ kind: 'error', message: result.error.message })
          return
        }
        if (!result.value.ok || result.value.text === undefined) {
          setState({ kind: 'error', message: result.value.reason ?? t('maven.failed', { p1: '?' }) })
          return
        }
        setState({ kind: 'ready', text: result.value.text })
      },
      (cause: unknown) => {
        if (!live) return
        setState({
          kind: 'error',
          message: cause instanceof Error ? cause.message : String(cause),
        })
      },
    )
    return () => {
      live = false
    }
  }, [moduleDir, sessionId])

  return (
    <section className="dsh-maven-pom-tab" aria-label={t('maven.effectivePom')}>
      {state.kind === 'loading' ? <p className="dsh-maven-note">{t('maven.effectivePomLoading')}</p> : null}
      {state.kind === 'error' ? <p className="dsh-maven-note is-error">{state.message}</p> : null}
      {state.kind === 'ready' ? (
        <CodeBlock
          code={state.text}
          lang={EFFECTIVE_POM_LANGUAGE}
          lineNumbers
          showHeader
          copyLabel={tShared('copy')}
          copiedLabel={tShared('copied')}
        />
      ) : null}
    </section>
  )
}

/**
 * 页签标题：实时读导航参数，`<模块名>/pom.xml (effective)`（spec §B 的形态）。
 * @param props - 槽运行时 props（`useTabInfo`）。
 * @returns 标题文字。
 */
export function EffectivePomTabTitle(props: PropsRuntime<'sidebar.right.pane.tab.title'>): ReactNode {
  const { tab } = props.useTabInfo()
  const moduleDir = moduleDirOfEffectivePomParams(tab.navigation.params) ?? ''
  return effectivePomTabTitle(moduleDir)
}
