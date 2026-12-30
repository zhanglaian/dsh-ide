// 极小的 **React hooks 测试运行器**（只给 `useFileDoc` 这类纯 hook 用）。
//
// 仓库测试零依赖（node --test，没有 jsdom / @testing-library），而我们要验证的
// 恰恰是「组件卸载 → 重挂」时草稿是否保留、两个视图挂载时是否共享草稿、保存 /
// 重载 / 关闭后草稿是否清掉。react-dom/server 不跑 effect；所以这里直接驱动
// React 18 的 dispatcher，跑真实 hook 代码（useState / useRef / useMemo /
// useCallback / useEffect / useSyncExternalStore），不 mock 任何生产逻辑。
//
// ⚠️ `__SECRET_INTERNALS...` 是 React 内部接口。它只出现在测试里；升级 React
//    大版本时若内部字段变了，这个文件会立刻报错（而不是静默假绿）。
import React from 'react'

const internals = React.__SECRET_INTERNALS_DO_NOT_USE_OR_YOU_WILL_BE_FIRED
const ReactCurrentDispatcher = internals.ReactCurrentDispatcher

/**
 * 依赖数组比较（`Object.is`，和 React 一致）。
 *
 * @param previous - 上一次依赖。
 * @param next - 这一次依赖。
 * @returns 变了为 true。
 */
function depsChanged(previous, next) {
  if (previous === undefined || next === undefined) return true
  if (previous === null || next === null) return true
  if (previous.length !== next.length) return true
  for (let index = 0; index < previous.length; index += 1) {
    if (!Object.is(previous[index], next[index])) return true
  }
  return false
}

/**
 * 挂一个「组件」；组件体里调用真实 hook 并返回测试要拿的结果。
 *
 * @param component - `() => result`，在 React dispatcher 下执行。
 * @returns `{ latest, render, settle, unmount }`。
 */
export function createHookRoot(component) {
  /** @type {Array<any>} */
  const cells = []
  let index = 0
  let dirty = true
  let unmounted = false
  let rendering = false
  let latest

  const schedule = () => {
    dirty = true
  }

  const dispatcher = {
    useState(initial) {
      const cellIndex = index
      index += 1
      if (cells[cellIndex] === undefined) {
        cells[cellIndex] = {
          kind: 'state',
          value: typeof initial === 'function' ? initial() : initial,
        }
      }
      const cell = cells[cellIndex]
      const setState = (next) => {
        if (unmounted) return
        const value = typeof next === 'function' ? next(cell.value) : next
        if (Object.is(value, cell.value)) return
        cell.value = value
        schedule()
      }
      return [cell.value, setState]
    },
    useRef(initial) {
      const cellIndex = index
      index += 1
      if (cells[cellIndex] === undefined) cells[cellIndex] = { current: initial }
      return cells[cellIndex]
    },
    useMemo(factory, deps) {
      const cellIndex = index
      index += 1
      const cell = cells[cellIndex]
      if (cell === undefined || depsChanged(cell.deps, deps)) {
        cells[cellIndex] = { kind: 'memo', deps, value: factory() }
      }
      return cells[cellIndex].value
    },
    useCallback(callback, deps) {
      return dispatcher.useMemo(() => callback, deps)
    },
    useEffect(effect, deps) {
      const cellIndex = index
      index += 1
      let cell = cells[cellIndex]
      if (cell === undefined) {
        cell = cells[cellIndex] = {
          kind: 'effect',
          deps: undefined,
          cleanup: undefined,
          installed: false,
          pending: undefined,
        }
      }
      if (!cell.installed || depsChanged(cell.deps, deps)) {
        cell.pending = effect
        cell.deps = deps
      }
    },
    useSyncExternalStore(subscribe, getSnapshot) {
      const value = getSnapshot()
      dispatcher.useEffect(
        () =>
          subscribe(() => {
            if (!unmounted) schedule()
          }),
        [subscribe],
      )
      return value
    },
    useDebugValue() {},
  }

  function flushEffects() {
    for (const cell of cells) {
      if (cell === undefined || cell.kind !== 'effect' || cell.pending === undefined) continue
      const effect = cell.pending
      cell.pending = undefined
      if (cell.installed) {
        const cleanup = cell.cleanup
        cell.cleanup = undefined
        if (typeof cleanup === 'function') cleanup()
      }
      cell.installed = true
      const cleanup = effect()
      cell.cleanup = typeof cleanup === 'function' ? cleanup : undefined
    }
  }

  function render() {
    if (unmounted || rendering) return latest
    rendering = true
    try {
      let guard = 0
      do {
        dirty = false
        index = 0
        const previous = ReactCurrentDispatcher.current
        ReactCurrentDispatcher.current = dispatcher
        try {
          latest = component()
        } finally {
          ReactCurrentDispatcher.current = previous
        }
        flushEffects()
        guard += 1
        if (guard > 100) throw new Error('hook 测试运行器：重渲染次数过多（可能死循环）')
      } while (dirty)
    } finally {
      rendering = false
    }
    return latest
  }

  function unmount() {
    if (unmounted) return
    unmounted = true
    for (const cell of cells) {
      if (cell === undefined || cell.kind !== 'effect') continue
      const cleanup = cell.cleanup
      cell.cleanup = undefined
      cell.installed = false
      if (typeof cleanup === 'function') cleanup()
    }
  }

  /**
   * 等异步载入 / 保存落地：让出事件循环并渲染脏状态。
   *
   * @param rounds - 最多等几轮 setImmediate。
   * @returns 最后一轮的结果。
   */
  async function settle(rounds = 10) {
    for (let round = 0; round < rounds; round += 1) {
      if (dirty) render()
      await new Promise((resolve) => setImmediate(resolve))
    }
    if (dirty) render()
    return latest
  }

  render()
  return {
    get latest() {
      return latest
    },
    render,
    settle,
    unmount,
  }
}
