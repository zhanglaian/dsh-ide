/**
 * 读一次"生效配置"，之后一直用它。
 *
 * ## 为什么要一个 hook 而不是直接 `currentCaps()`
 *
 * `currentCaps()` 是同步的，第一次渲染时可能还没拉到（插件刚加载、页签刚恢复）。
 * 直接用它会让组件先按默认值渲染一次，然后永远不更新 —— 用户改了
 * `maxEditableBytes` 却看不到变化。
 *
 * 这里：**首帧用同步缓存（或编译期默认值）**，同时在 effect 里拉一次真的。
 * 拉回来 `setCaps` → 重渲染。`loadCaps()` 内部自己做了去重和缓存，所以
 * 十个页签同时挂载也只发一次请求。
 */
import { useEffect, useState } from 'react'
import type { FilesCaps } from '../contract.js'
import { DEFAULT_CAPS, currentCaps, loadCaps } from './api.js'

/**
 * 取生效配置。
 *
 * @returns 配置；首次渲染时可能是默认值。
 */
export function useCaps(): FilesCaps {
  const [caps, setCaps] = useState<FilesCaps>(() => currentCaps() ?? DEFAULT_CAPS)
  useEffect(() => {
    let alive = true
    void loadCaps()
      .then((next) => {
        if (alive) setCaps(next)
      })
      .catch(() => {
        // 拉不到就用默认值：配置不该成为"文件看不了"的理由。
      })
    return () => {
      alive = false
    }
  }, [])
  return caps
}
