/**
 * 「Git 路径」节的面板：只补一个「选择目录…」按钮。
 *
 * 路径本身由节里的 `path` 行显示 / 手动编辑；这个面板负责把平台的目录选择器
 * 接上，选完立即写回并通知 IDE 配置页重新读值（`notifyGitPathChanged`），
 * 这样上面的输入框会立刻显示新选中的目录。
 */
import { useState, type ReactNode } from 'react'
import { requestGitDirectoryPick } from './git-path-picker.js'
import { notifyGitPathChanged } from './ide-config.js'
import { t } from './locale/index.js'
import { gitClient } from './remote.js'

/** 面板样式（度量与颜色对齐 Git 设置页的按钮）。 */
const PATH_PANEL_CSS = `
.dsh-git-path-panel { display: flex; flex-direction: column; gap: 8px; margin-top: 8px; }
.dsh-git-path-panel-actions { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.dsh-git-path-panel-button { height: 32px; padding: 0 12px; border: .5px solid var(--dsw-alias-border-l4); border-radius: var(--dsw-radius-md); background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); font: inherit; cursor: pointer; }
.dsh-git-path-panel-button:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); }
.dsh-git-path-panel-button:disabled { opacity: .5; cursor: default; }
.dsh-git-path-panel-error { margin: 0; color: var(--dsw-alias-state-error-primary); font-size: 12px; line-height: 18px; }
`

/**
 * Git 路径节的面板。
 * @returns 目录选择按钮与保存失败提示。
 */
export function GitPathPanel(): ReactNode {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | undefined>(undefined)

  const save = async (path: string): Promise<void> => {
    const client = gitClient()
    if (client === undefined) {
      setError(t('settings.remoteReady'))
      return
    }
    setBusy(true)
    setError(undefined)
    try {
      const result = await client.git.saveGitPathSettings({ path })
      if (!result.ok) {
        setError(t('settings.saveFailed', { p1: JSON.stringify(result.error) }))
        return
      }
      notifyGitPathChanged()
    } catch (cause: unknown) {
      setError(t('settings.saveFailed2', { p1: String(cause) }))
    } finally {
      setBusy(false)
    }
  }

  const choose = (): void => {
    if (busy) return
    setError(undefined)
    requestGitDirectoryPick({
      apply: (path) => {
        void save(path)
      },
      onError: (message) => {
        setError(message)
      },
    })
  }

  return (
    <div className="dsh-git-path-panel" data-git-path-panel="">
      <style>{PATH_PANEL_CSS}</style>
      <div className="dsh-git-path-panel-actions">
        <button
          type="button"
          className="dsh-git-path-panel-button"
          data-git-path-choose=""
          disabled={busy}
          onClick={choose}
        >
          {t('settings.gitPathChooseDirectory')}
        </button>
      </div>
      {error === undefined ? null : (
        <p className="dsh-git-path-panel-error" role="alert">
          {error}
        </p>
      )}
    </div>
  )
}
