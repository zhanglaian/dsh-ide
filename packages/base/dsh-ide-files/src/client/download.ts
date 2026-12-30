/**
 * 触发一次**浏览器下载**，不留下空白页签。
 *
 * ## 为什么不能 `window.open(url, '_blank')`
 *
 * 用户实拍：
 *
 * > 这个下载有点问题，会在我们打开一个新浏览器页签
 *
 * 截图里那个页签是**白的**。原因是 `window.open(..., '_blank')` 会**先开页签**，
 * 然后响应里的 `Content-Disposition: attachment` 才让浏览器改去下载 ——
 * 那个页签已经开出来了，Chrome 不会替你收回去。
 *
 * 正确的做法是**在当前文档里点一个隐藏的 `<a href>`**：浏览器看到附件头就直接
 * 落盘，页面既不跳转也不开新页签。这也是"下载"这类动作的标准写法。
 *
 * ## 为什么不加 `download` 属性
 *
 * 服务端已经给了 `Content-Disposition: attachment; filename*=UTF-8''…`
 * （中文名走 RFC 5987），文件名由它决定最准。加了 `download=""` 反而会把命名
 * 交回 URL —— 我们的 URL 是 `/devtools-files/file?session=…&path=…`，
 * 末段是 `file`，会下成一个叫 `file` 的东西。
 *
 * @param url - 同源下载地址（`fileUrl(..., true)`）。
 */
export function triggerDownload(url: string): void {
  if (typeof document === 'undefined') return
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.rel = 'noopener'
  anchor.style.display = 'none'
  document.body.append(anchor)
  anchor.click()
  anchor.remove()
}

/**
 * 把**已经在内存里**的字节存成文件（下载的默认路径，见 `transfer.ts`）。
 *
 * 和 {@link triggerDownload} 的区别：这里必须自己给文件名 —— blob: URL 没有
 * `Content-Disposition`，不给 `download` 属性就会存成随机串。`rel` 同样是
 * `noopener`：对象 URL 也是"当前页面自己点的"，别让它有 opener。
 *
 * @param blob - 文件内容。
 * @param name - 文件名（浏览器会按需去重成 `name (1).ext`）。
 */
export function saveBlob(blob: Blob, name: string): void {
  if (typeof document === 'undefined') return
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = name
  anchor.rel = 'noopener'
  anchor.style.display = 'none'
  document.body.append(anchor)
  anchor.click()
  anchor.remove()
  // 立刻 revoke 会让部分浏览器来不及读；10s 足够，也不会长期占内存。
  setTimeout(() => URL.revokeObjectURL(url), 10_000)
}
