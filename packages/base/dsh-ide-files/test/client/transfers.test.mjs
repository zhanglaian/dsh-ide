// 传输（上传 / 下载）与后台任务报送 —— 用户实拍"看不到进度、失败了也不知道"。
//
// 这里钉三件事：
//   ① 上传进度事件真的被收下来、报给了任务（而不是等到结束才知道结果）；
//   ② 失败带上**可读原因**（路由回的是 `{error}` JSON，别把整段正文塞进界面）；
//   ③ 下载按字节推进、超过上限时**不读**（退回浏览器下载），不把标签页的堆撑爆。
//
// 被测代码是 `tsc` 编译到 `.scratch/client/` 的产物（见 package.json 的 test 脚本）。
import assert from 'node:assert/strict'
import test from 'node:test'
import { installDom } from './dom.mjs'

installDom()
const background = await import('../../.scratch/client/client/background.js')
const transfer = await import('../../.scratch/client/client/transfer.js')
const api = await import('../../.scratch/client/client/api.js')
const remote = await import('../../.scratch/client/client/remote.js')

/**
 * 造一个假进度事件。
 *
 * @param loaded - 已传字节。
 * @param total - 总字节。
 * @returns 事件对象。
 */
function progressEvent(loaded, total) {
  return { loaded, total, lengthComputable: total > 0 }
}

/** 最近一次创建的假 XHR。 */
let lastXhr

/**
 * 装一个假 `XMLHttpRequest`。
 *
 * `behaviour` 决定 `send()` 之后发生什么：先发一串上传进度，再按结果触发
 * `onload` / `onerror`。
 *
 * @param behaviour - `{ chunks, status, body, networkError }`。
 */
function installFakeXhr(behaviour) {
  class FakeXhr {
    constructor() {
      this.upload = {}
      this.status = 0
      this.responseText = ''
      this.sentBody = undefined
      this.opened = undefined
      lastXhr = this
    }

    open(method, url) {
      this.opened = { method, url }
    }

    send(body) {
      this.sentBody = body
      for (const chunk of behaviour.chunks ?? []) this.upload.onprogress?.(progressEvent(chunk, behaviour.total))
      if (behaviour.networkError === true) {
        this.onerror?.()
        return
      }
      this.status = behaviour.status ?? 200
      this.responseText = behaviour.body ?? ''
      this.onload?.()
    }
  }
  globalThis.XMLHttpRequest = FakeXhr
}

/**
 * 造一个假 `Response`（只实现 `downloadToBlob` 用到的那几个成员）。
 *
 * @param options - `{ status, headers, chunks, errorBody }`。
 * @returns Response 形状的对象。
 */
function fakeResponse(options) {
  const chunks = options.chunks ?? []
  let index = 0
  let cancelled = false
  return {
    ok: (options.status ?? 200) >= 200 && (options.status ?? 200) < 300,
    status: options.status ?? 200,
    headers: { get: (name) => (name.toLowerCase() === 'content-length' ? (options.contentLength ?? null) : null) },
    async text() {
      return options.errorBody ?? ''
    },
    body: {
      async cancel() {
        cancelled = true
      },
      getReader() {
        return {
          async read() {
            if (index >= chunks.length) return { done: true, value: undefined }
            const value = new TextEncoder().encode(chunks[index])
            index += 1
            return { done: false, value }
          },
        }
      },
    },
    /** 测试用：流有没有被取消。 */
    get cancelled() {
      return cancelled
    },
  }
}

// ────────────────────────────── 任务报送 ──────────────────────────────

test('★ 没有工作台时不开任务：beginTransferTask 返回 undefined，业务照跑', () => {
  background.installBackgroundTasks(undefined)
  assert.equal(background.beginTransferTask({ sessionId: 's1', title: '上传 a.txt' }), undefined)
})

test('★ 任务上报：字节进度 + 百分比、失败原因、只收尾一次', () => {
  const calls = []
  background.installBackgroundTasks({
    begin: (input) => calls.push(['begin', input]),
    update: (id, patch) => calls.push(['update', id, patch]),
    finish: (id, state, detail) => calls.push(['finish', id, state, detail]),
  })
  try {
    const task = background.beginTransferTask({
      sessionId: 's1',
      title: '上传 2 个文件',
      detail: 'a.txt',
      progress: { done: 0, total: 200 },
    })
    assert.ok(task !== undefined)
    task.update({ done: 50, total: 200 }, 'a.txt')
    task.finish('failed', 'a.txt: 磁盘满了')
    // 竞态：失败之后迟到的成功不该把记录改回去。
    task.finish('succeeded')

    const begin = calls.find((call) => call[0] === 'begin')
    assert.equal(begin[1].sessionId, 's1')
    assert.equal(begin[1].title, '上传 2 个文件')
    assert.deepEqual(begin[1].progress.bytes, { done: 0, total: 200 })
    assert.equal(begin[1].progress.percent, 0)

    const update = calls.find((call) => call[0] === 'update')
    assert.deepEqual(update[2].progress.bytes, { done: 50, total: 200 })
    assert.equal(update[2].progress.percent, 25)
    assert.equal(update[2].detail, 'a.txt')

    const finishes = calls.filter((call) => call[0] === 'finish')
    assert.equal(finishes.length, 1, '收尾被调用了不止一次')
    assert.equal(finishes[0][2], 'failed')
    assert.equal(finishes[0][3], 'a.txt: 磁盘满了')
  } finally {
    background.installBackgroundTasks(undefined)
  }
})

test('字节 → 百分比：总长未知 / 非正数时给 undefined（界面画不定量动画）', () => {
  assert.equal(background.percentOf({ done: 10 }), undefined)
  assert.equal(background.percentOf({ done: 10, total: 0 }), undefined)
  assert.equal(background.percentOf({ done: 0, total: 8 }), 0)
  assert.equal(background.percentOf({ done: 4, total: 8 }), 50)
  // 超传（服务端收到的不该超过声明，但别让百分比飞出 100）。
  assert.equal(background.percentOf({ done: 99, total: 8 }), 100)
})

// ────────────────────────────── 上传 ──────────────────────────────

test('★ 上传：进度事件逐条报出来，2xx 才算成功', async () => {
  installFakeXhr({ chunks: [10, 60, 100], total: 100 })
  const seen = []
  const file = { name: 'a.txt', size: 100 }
  await transfer.uploadFile('/upload?x=1', file, { onProgress: (progress) => seen.push(progress) })

  assert.deepEqual(lastXhr.opened, { method: 'POST', url: '/upload?x=1' })
  assert.equal(lastXhr.sentBody, file, '请求体必须就是文件本体（路由按原始字节流收）')
  assert.equal(seen[0].done, 0, '开始前先报一次 0（状态条立刻出现）')
  assert.ok(seen.some((progress) => progress.done === 60 && progress.total === 100), '中间进度丢了')
  assert.equal(seen.at(-1).done, 100)
})

test('★ 上传失败带可读原因：路由的 {error} JSON 被拆出来，不是整段正文', async () => {
  installFakeXhr({ status: 500, body: JSON.stringify({ error: '上传超过 536870912 字节上限' }) })
  await assert.rejects(
    transfer.uploadFile('/upload', { name: 'a.bin', size: 10 }),
    (error) => {
      assert.ok(error instanceof transfer.TransferError)
      assert.equal(error.status, 500)
      assert.equal(error.message, '上传超过 536870912 字节上限')
      return true
    },
  )
})

test('上传网络中断：抛 TransferError，状态码为空', async () => {
  installFakeXhr({ networkError: true })
  await assert.rejects(transfer.uploadFile('/upload', { name: 'a.txt', size: 1 }), (error) => {
    assert.equal(error.status, undefined)
    assert.match(error.message, /网络/)
    return true
  })
})

// ────────────────────────────── 下载 ──────────────────────────────

test('★ 下载：按块报进度，读完给出整份字节', async () => {
  const seen = []
  globalThis.fetch = async () => fakeResponse({ chunks: ['abc', 'defg'], contentLength: '7' })
  const outcome = await transfer.downloadToBlob('/file?x=1', { onProgress: (progress) => seen.push(progress) })

  assert.equal(outcome.kind, 'blob')
  assert.equal(outcome.blob.size, 7)
  assert.deepEqual(seen, [
    { done: 3, total: 7 },
    { done: 7, total: 7 },
  ])
})

test('★ 下载超上限：**不读**，取消流并让调用方交给浏览器', async () => {
  const response = fakeResponse({ chunks: ['abc'], contentLength: String(1024 * 1024) })
  globalThis.fetch = async () => response
  const outcome = await transfer.downloadToBlob('/file?x=1', { maxBytes: 1024 })

  assert.equal(outcome.kind, 'too-large')
  assert.equal(outcome.total, 1024 * 1024)
  assert.equal(response.cancelled, true, '决定不读了却没取消流（会在后台把流量跑完）')
})

test('下载被拒（403/404）：抛带状态码与原因的 TransferError', async () => {
  globalThis.fetch = async () => fakeResponse({ status: 403, errorBody: 'forbidden' })
  await assert.rejects(transfer.downloadToBlob('/file?x=1'), (error) => {
    assert.equal(error.status, 403)
    assert.equal(error.message, 'forbidden')
    return true
  })
})

test('没有 content-length 时也能读完：总长按实际字节补上', async () => {
  globalThis.fetch = async () => fakeResponse({ chunks: ['abc'] })
  const outcome = await transfer.downloadToBlob('/file?x=1')
  assert.equal(outcome.kind, 'blob')
  assert.equal(outcome.total, 3)
})

// ────────────────────────────── 面板接线 ──────────────────────────────

test('★ 面板的提示是 Toast（悬浮层），不再用会顶动布局的横条', async () => {
  const { readFileSync } = await import('node:fs')
  const panel = readFileSync(new URL('../../src/client/tree/FilesPanel.tsx', import.meta.url), 'utf8')
  // 历史：`dsh-files-banner` 插在文件树上面，出现/消失各顶一次布局 —— 用户实拍
  // "会闪烁、会抖动"。现在是 portal 到 body 的 Toast。
  // 只看**JSX 用法**（注释里会提到这个类名，用来解释为什么不再用它）。
  assert.ok(!panel.includes('className="dsh-files-banner'), '面板又在画内联横条了')
  assert.ok(panel.includes('<Toast'), '面板没有用 Toast')
  // 上传/下载都必须报到任务面（工作台缺席时 begin 自己降级成 undefined）。
  assert.ok(panel.includes('beginTransferTask('), '传输没有报到后台任务')
  assert.ok(panel.includes('uploadFile('), '上传没有走带进度的实现')
  assert.ok(panel.includes('downloadToBlob('), '下载没有走带进度的实现')
})

// ────────────────────────────── 目标目录 ──────────────────────────────

test('★ 拖文件夹上传：目标目录**逐级**建出来，已存在的当成功', async () => {
  /*
   * 用户实拍：拖一个 `app` 文件夹到 `python` 上 →
   *   `ENOENT: …/python/app/Screenshot….png.dsh-upload-…`
   * 宿主的上传路由只写文件、不建目录，客户端得先把目录树补齐。
   */
  const created = []
  remote.installFilesClient({
    createEntry: async (_sessionId, path, kind) => {
      created.push(`${kind}:${path}`)
      // 父目录已经在了：这条必须被当成成功跳过，不能让整批上传失败。
      if (path === 'python') {
        return { ok: false, error: { code: 'devtools-files/exists', message: '已经存在：python' } }
      }
      return { ok: true, value: { path } }
    },
  })
  try {
    await api.ensureDirectories('s1', ['python/app', 'python/app/assets'])
  } finally {
    remote.uninstallFilesClient()
  }
  // 浅的在前（父目录不存在时建子目录必然 not-found），每级只建一次。
  assert.deepEqual(created, ['directory:python', 'directory:python/app', 'directory:python/app/assets'])
})

test('建目录时不是"已存在"的错误要往外抛（权限 / 工作区外）', async () => {
  remote.installFilesClient({
    createEntry: async () => ({ ok: false, error: { code: 'devtools-files/outside-workspace', message: '路径落在工作区外' } }),
  })
  try {
    await assert.rejects(api.ensureDirectories('s1', ['a/b']), /工作区外/u)
  } finally {
    remote.uninstallFilesClient()
  }
})

test('★ 上传前先建目录（面板接线）', async () => {
  const { readFileSync } = await import('node:fs')
  const panel = readFileSync(new URL('../../src/client/tree/FilesPanel.tsx', import.meta.url), 'utf8')
  assert.ok(panel.includes('await ensureDirectories('), '上传前没有把目标目录建出来')
  // 落点目录本身不是要建的东西（空 = 工作区根，库里也没有"根"这个目录）。
  assert.ok(panel.includes("parents.filter((path) => path !== '')"), '把工作区根当成目录去建了')
})
