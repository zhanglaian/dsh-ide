/**
 * 内存 WorkspaceEditHost（测试用）：实现 readFile / exists / versionOf / writeFile /
 * deleteFile / rename / createFile，并可对下一次指定操作注入失败（测 apply 中途回滚）。
 */
export function createMemoryWorkspaceHost(initial = {}, options = {}) {
  const files = new Map(Object.entries(initial))
  const versions = new Map(Object.entries(options.versions ?? {}))
  const calls = []
  let failRule

  const checkFail = (op, ...args) => {
    if (failRule === undefined || failRule.op !== op || !failRule.match(...args)) return
    const rule = failRule
    failRule = undefined
    throw new Error(rule.message)
  }

  const host = {
    files,
    versions,
    calls,
    /** 让下一次匹配的 op 调用抛错（一次性）。 */
    failNext(op, match, message = 'injected failure') {
      failRule = { op, match: match ?? (() => true), message }
      return host
    },
    /** 当前文件内容快照。 */
    snapshot() {
      return Object.fromEntries([...files.entries()].sort(([a], [b]) => a.localeCompare(b)))
    },
    async readFile(uri) {
      calls.push({ op: 'readFile', uri })
      return files.get(uri)
    },
    async exists(uri) {
      calls.push({ op: 'exists', uri })
      return files.has(uri)
    },
    async versionOf(uri) {
      calls.push({ op: 'versionOf', uri })
      return versions.get(uri)
    },
    async writeFile(uri, content) {
      calls.push({ op: 'writeFile', uri, content })
      checkFail('writeFile', uri, content)
      files.set(uri, content)
      versions.set(uri, (versions.get(uri) ?? 0) + 1)
    },
    async deleteFile(uri, recursive = false) {
      calls.push({ op: 'deleteFile', uri, recursive })
      checkFail('deleteFile', uri, recursive)
      if (!files.has(uri)) throw new Error(`ENOENT: "${uri}" does not exist`)
      files.delete(uri)
    },
    async rename(oldUri, newUri, overwrite = false) {
      calls.push({ op: 'rename', oldUri, newUri, overwrite })
      checkFail('rename', oldUri, newUri, overwrite)
      if (!files.has(oldUri)) throw new Error(`ENOENT: "${oldUri}" does not exist`)
      if (files.has(newUri) && overwrite !== true) throw new Error(`EEXIST: "${newUri}" already exists`)
      files.set(newUri, files.get(oldUri))
      files.delete(oldUri)
    },
    async createFile(uri, overwrite = false) {
      calls.push({ op: 'createFile', uri, overwrite })
      checkFail('createFile', uri, overwrite)
      if (files.has(uri) && overwrite !== true) throw new Error(`EEXIST: "${uri}" already exists`)
      files.set(uri, '')
    },
  }
  return host
}
