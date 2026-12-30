// 裸 HTTP 路由的**集成**测试 —— 真起一个 http server，真发请求。
//
// 为什么不做成源码级断言：这个文件守的几条不变量全是**时序**的
// （先 open 再 writeHead、提交后只许 destroy），源码里看着对、跑起来
// 可能完全不是那回事。必须真的走一遍 socket。
//
// 最贵的一条是 `streamFile` 的 ENOENT 回归：
//
//   `createReadStream` 的失败是**异步**到达的。先 `writeHead(200, {content-length})`
//   再等数据的话，文件不存在时响应头已经发出去了，只能 `destroy()` ——
//   浏览器看到"连接被重置"，而不是一个能看懂的 404。
//
//   这条回归的构造方式：让假 `ctx.fs.stat` **撒谎**（说文件存在、有大小），
//   而磁盘上没有它 —— 正好复现"stat 和 open 之间文件被删了"那个窗口。
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, mkdir, writeFile, rm, realpath, readFile, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, relative, isAbsolute } from 'node:path'
import { stat as statReal } from 'node:fs/promises'
import test from 'node:test'
import { registerHealthRoute, registerRoutes } from '../lib/routes.js'
import { createDeclarationIndex } from '../lib/search/declaration-index.js'

/** 一个会话的假 header。 */
const SESSION = 'sess-1'

/**
 * 造一个够用的假 ctx。
 *
 * 只实现路由真的会碰的那几个成员 —— 多实现一个就多一处"测试通过但真实
 * 环境不同"的风险。
 *
 * @param root - 工作区根绝对路径。
 * @param options - 可选的行为开关。
 * @returns `{ ctx, registered }`。
 */
function fakeContext(root, options = {}) {
  const registered = []
  const ctx = {
    webServer: {
      host: options.host ?? '127.0.0.1',
      register(entry) {
        registered.push(entry)
        return () => {
          const at = registered.indexOf(entry)
          if (at !== -1) registered.splice(at, 1)
        }
      },
    },
    fs: {
      async resolve(path, opts) {
        const base = opts?.cwd ?? root
        const absolute = resolve(base, path)
        // ★ 跟随软链接，和真实 `ctx.fs.resolve` 一致 —— 围栏测试靠这个。
        //   路径不存在时 realpath 会抛，退化成 resolve 的结果（"不存在的目标"）。
        try {
          return { targetKey: await realpath(absolute), displayPath: absolute }
        } catch {
          return { targetKey: absolute, displayPath: absolute }
        }
      },
      processPath: (target) => target.targetKey,
      contains(parent, child) {
        const rel = relative(parent.targetKey, child.targetKey)
        return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
      },
      async stat(target) {
        // 撒谎模式：假装文件存在（用来复现 stat 与 open 之间的删除窗口）。
        if (options.lieAboutExists?.has(target.targetKey) === true) {
          return { version: 'v1', type: 'file', size: 42 }
        }
        try {
          const info = await statReal(target.targetKey)
          const type = info.isDirectory() ? 'directory' : info.isFile() ? 'file' : 'other'
          return { version: 'v1', type, size: info.size }
        } catch {
          return undefined
        }
      },
      async readText(target) {
        const text = await readFile(target.targetKey, 'utf8')
        // 和真实 `ctx.fs.readText` 一致：含 NUL 的文件按二进制拒绝（搜索会跳过它）。
        if (text.includes('\u0000')) throw new Error('not-text')
        return text
      },
      /*
       * 全文查找（`/search`）要 BFS 列目录；这里按真实磁盘实现一份，
       * 目标身份沿用 `resolve` 那套（`targetKey` 就是绝对路径）。
       */
      async listDir(target) {
        const names = await readdir(target.targetKey)
        const entries = []
        for (const name of names) {
          const absolute = join(target.targetKey, name)
          const info = await statReal(absolute)
          const type = info.isDirectory() ? 'directory' : info.isFile() ? 'file' : 'other'
          entries.push({
            name,
            type,
            target: { targetKey: absolute, displayPath: absolute },
            size: info.size,
          })
        }
        return entries.sort((a, b) => a.name.localeCompare(b.name))
      },
    },
    sessions: {
      get(id) {
        return id === SESSION ? { header: { cwd: root } } : undefined
      },
    },
    sandboxPolicy: { workspaceRoot: root },
    get(name) {
      // 可选服务：runs 的符号查询面（附 A.3）。没传 `options.runs` 时就是 undefined。
      if (name === 'runs') return options.runs
      if (name === 'sessionPersistence') return undefined
      return undefined
    },
  }
  return { ctx, registered }
}

/**
 * 把注册的路由挂到一个真的 http server 上。
 *
 * 这里刻意**重新实现一遍** exact / prefix 的分发（不复用平台代码）：
 * 我们要测的是我们自己的 handler，不是平台的 router。
 *
 * @param registered - `webServer.register` 收到的条目。
 * @returns `{ url, close }`。
 */
async function serve(registered) {
  const server = createServer((req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://localhost').pathname
    for (const entry of registered) {
      if (entry.kind === 'exact' && entry.path === pathname) {
        void entry.handler(req, res)
        return
      }
      if (entry.kind === 'prefix' && pathname.startsWith(entry.path)) {
        void entry.handler(req, res)
        return
      }
    }
    res.writeHead(404, { 'content-type': 'text/plain' })
    res.end('no route')
  })
  await new Promise((done) => server.listen(0, '127.0.0.1', done))
  const address = server.address()
  const port = typeof address === 'object' && address !== null ? address.port : 0
  return {
    url: `http://127.0.0.1:${String(port)}`,
    close: () =>
      new Promise((done) => {
        // ⚠️ 必须先掐掉存活连接：`fetch` 默认 keep-alive，`server.close()` 只会
        //    停止接受新连接、**等**已有连接自己结束 —— 测试会一直挂在这里。
        server.closeAllConnections()
        server.close(() => done())
      }),
  }
}

/**
 * 建一个临时工作区，跑一段测试，然后删掉。
 *
 * @param files - 相对路径 → 内容。
 * @param run - 收到根路径。
 */
async function withWorkspace(files, run) {
  const created = await mkdtemp(join(tmpdir(), 'dsh-files-'))
  for (const [rel, body] of Object.entries(files)) {
    const absolute = join(created, rel)
    await mkdir(resolve(absolute, '..'), { recursive: true })
    await writeFile(absolute, body)
  }
  // ⚠️ 必须把 `realpath` 之后的形式交给测试体：macOS 的 `mkdtemp` 给的是
  //    `/var/folders/...`，而那是 `/private/var/folders/...` 的软链接 ——
  //    `ctx.fs.resolve` 会跟随它，于是"我们算出来的绝对路径"和"handler 算出来的"
  //    对不上（靠绝对路径比对的桩会静默失效）。
  const root = await realpath(created)
  try {
    await run(root)
  } finally {
    await rm(created, { recursive: true, force: true })
  }
}

/** 起服务 + 跑一段测试 + 收摊。 */
async function withRoutes(root, options, run) {
  const { ctx, registered } = fakeContext(root, options)
  // 索引由插件的 `apply()` 建好并持有，路由只读它（见 `routes.ts` 的 `registerRoutes`）。
  const dispose = registerRoutes(ctx, createDeclarationIndex())
  const server = await serve(registered)
  try {
    await run(server.url)
  } finally {
    await server.close()
    dispose()
  }
}

test('★ streamFile：文件在 stat 之后消失时，回的是干净的 404，不是连接重置', async () => {
  await withWorkspace({ 'gone.txt': 'x' }, async (root) => {
    const ghost = join(root, 'gone.txt')
    // 复现"stat 说存在、open 时已经没了"的窗口。
    await withRoutes(root, { lieAboutExists: new Set([ghost]) }, async (base) => {
      await rm(ghost, { force: true })
      const response = await fetch(`${base}/devtools-files/file?session=${SESSION}&path=gone.txt`)
      // ★ 关键：状态行还没提交，所以这里必须是 404，而不是 fetch 抛
      //   `ECONNRESET` / `UND_ERR_SOCKET`。
      assert.equal(response.status, 404, '响应头已经发出去了 —— writeHead 早于 open')
      assert.equal(await response.text(), 'not found')
      // 而且**不能**带 content-length：说明 200 那组头一个都没发出去。
      assert.equal(response.headers.get('content-length'), null)
    })
  })
})

test('GET /file 正常发字节：content-length / no-store / nosniff', async () => {
  await withWorkspace({ 'a.txt': 'hello 世界' }, async (root) => {
    await withRoutes(root, {}, async (base) => {
      const response = await fetch(`${base}/devtools-files/file?session=${SESSION}&path=a.txt`)
      assert.equal(response.status, 200)
      assert.equal(await response.text(), 'hello 世界')
      assert.equal(response.headers.get('cache-control'), 'no-store', '工作区文件随时会变，不能缓存')
      assert.equal(response.headers.get('x-content-type-options'), 'nosniff')
      assert.equal(response.headers.get('content-length'), String(Buffer.byteLength('hello 世界')))
      assert.match(response.headers.get('content-type'), /^text\/plain/)
    })
  })
})

test('★ SVG 单独加沙箱 CSP，普通图片不加', async () => {
  await withWorkspace(
    { 'logo.svg': '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>', 'p.png': 'not really a png' },
    async (root) => {
      await withRoutes(root, {}, async (base) => {
        const svg = await fetch(`${base}/devtools-files/file?session=${SESSION}&path=logo.svg`)
        assert.match(svg.headers.get('content-type'), /^image\/svg\+xml/)
        assert.equal(
          svg.headers.get('content-security-policy'),
          "sandbox; default-src 'none'; style-src 'unsafe-inline'",
          'SVG 是可执行的 XML —— 没有这个头，工作区里的脚本就进了页面同源上下文',
        )
        const png = await fetch(`${base}/devtools-files/file?session=${SESSION}&path=p.png`)
        assert.match(png.headers.get('content-type'), /^image\/png/)
        assert.equal(png.headers.get('content-security-policy'), null, '普通图片不需要也不该有 CSP')
      })
    },
  )
})

test('download=1 加 Content-Disposition，中文名走 RFC 5987', async () => {
  await withWorkspace({ '报告.md': '# 报告' }, async (root) => {
    await withRoutes(root, {}, async (base) => {
      const response = await fetch(
        `${base}/devtools-files/file?session=${SESSION}&path=${encodeURIComponent('报告.md')}&download=1`,
      )
      const disposition = response.headers.get('content-disposition') ?? ''
      assert.match(disposition, /^attachment;/)
      // ASCII 那半是替换过的，UTF-8 那半是真的名字（中文不能裸放进 filename="..."）。
      assert.match(disposition, /filename\*=UTF-8''%E6%8A%A5%E5%91%8A\.md/)
      assert.ok(!disposition.includes('报告'), 'ASCII 半里不该出现原始非 ASCII 字符')
      assert.equal(await response.text(), '# 报告')
    })
  })
})

test('★ 路径穿越与工作区外软链接一律 404', async (t) => {
  await withWorkspace({ 'inside.txt': 'in' }, async (root) => {
    // 在工作区外造一个真文件，再在工作区内放一个指向它的软链接。
    const outside = await mkdtemp(join(tmpdir(), 'dsh-outside-'))
    await writeFile(join(outside, 'secret.txt'), 'secret')
    // Windows 上创建符号链接要 SeCreateSymbolicLinkPrivilege（管理员或开发者模式），
    // 普通账号是 EPERM。真造不出来就退化成"只测路径穿越"，并大声说明缺了哪一半：
    // 别把 case 静默删掉 —— 那等于围栏最危险的那条断言悄悄消失了。
    let linked = true
    try {
      await (await import('node:fs/promises')).symlink(join(outside, 'secret.txt'), join(root, 'link.txt'))
    } catch (error) {
      if (error.code !== 'EPERM' && error.code !== 'EACCES') throw error
      linked = false
      // ★ 用 `t.diagnostic` 而不是 `console.log`：`node --test` 用子进程 stdout
      //   传协议消息，直接写 stdout 偶发把帧打坏（Node 22 上表现为
      //   `Unable to deserialize cloned data`，整个测试文件"uncaughtException"）。
      t.diagnostic('  ↷ 跳过软链接那一半：这台 Windows 没有创建符号链接的权限（EPERM）；路径穿越仍然断言')
    }
    try {
      await withRoutes(root, {}, async (base) => {
        for (const path of ['../../etc/passwd', '..%2F..%2Fetc%2Fpasswd', '/etc/passwd', 'a/../../../etc/passwd']) {
          const response = await fetch(`${base}/devtools-files/file?session=${SESSION}&path=${path}`)
          assert.equal(response.status, 404, `${path} 应该被拒绝`)
          const body = await response.text()
          // 正文里可以带一句人话解释（text/plain + nosniff，没有反射面），
          // 但绝不能把系统文件的内容吐出来。
          assert.ok(!body.includes('root:'), `${path} 把 /etc/passwd 的内容发出去了`)
          assert.ok(!body.includes(outside), '正文里不该出现工作区外的绝对路径')
        }
        if (linked) {
          // ★ 软链接指向工作区外：`ctx.fs.resolve` 会跟随它，`contains` 必须挡住。
          const escaped = await fetch(`${base}/devtools-files/file?session=${SESSION}&path=link.txt`)
          assert.equal(escaped.status, 404, '跟着软链接读到工作区外了 —— 围栏失效')
          assert.notEqual(await escaped.text(), 'secret')
        }
      })
    } finally {
      await rm(outside, { recursive: true, force: true })
    }
  })
})

test('★ Host 不是回环就 403（DNS rebinding 围栏）', async () => {
  await withWorkspace({ 'a.txt': 'x' }, async (root) => {
    await withRoutes(root, {}, async (base) => {
      const port = new URL(base).port
      const status = await rawStatus(`${base}/devtools-files/file?session=${SESSION}&path=a.txt`, {
        headers: { host: `evil.example.com:${port}` },
      })
      assert.equal(status, 403)
      // 绑定 0.0.0.0 时放行：用户显式选了 LAN 暴露。
      await withRoutes(root, { host: '0.0.0.0' }, async (lan) => {
        const lanPort = new URL(lan).port
        const ok = await rawStatus(`${lan}/devtools-files/file?session=${SESSION}&path=a.txt`, {
          headers: { host: `evil.example.com:${lanPort}` },
        })
        assert.equal(ok, 200)
      })
    })
  })
})

test('方法 / 会话参数的错误分支各自有自己的状态码', async () => {
  await withWorkspace({ 'a.txt': 'x' }, async (root) => {
    await withRoutes(root, {}, async (base) => {
      assert.equal(await rawStatus(`${base}/devtools-files/file?path=a.txt`, { method: 'POST' }), 405)
      assert.equal(await rawStatus(`${base}/devtools-files/file?path=a.txt`), 400, '少了 session')
      assert.equal(await rawStatus(`${base}/devtools-files/file?session=nope&path=a.txt`), 404, '会话不存在')
      assert.equal(await rawStatus(`${base}/devtools-files/file?session=${SESSION}&path=missing.txt`), 404)
      // 目录不是文件。
      assert.equal(await rawStatus(`${base}/devtools-files/file?session=${SESSION}&path=.`), 404)
    })
  })
})

test('★ HTML 路由：沙箱头里没有 allow-same-origin', async () => {
  await withWorkspace({ 'index.html': '<h1>hi</h1>', 'sub/page.html': '<p>sub</p>', 'note.txt': 'plain' }, async (root) => {
    await withRoutes(root, {}, async (base) => {
      const page = await fetch(`${base}/devtools-files/html/${SESSION}/index.html`)
      const csp = page.headers.get('content-security-policy') ?? ''
      assert.match(csp, /^sandbox /)
      assert.ok(
        !csp.includes('allow-same-origin'),
        'allow-same-origin 会让沙箱形同虚设 —— 预览页就能碰应用的 cookie / localStorage',
      )
      assert.match(csp, /object-src 'none'/)
      assert.equal(page.headers.get('referrer-policy'), 'no-referrer')
      assert.equal(await page.text(), '<h1>hi</h1>')

      // 目录 → 优先该目录下的 index.html；没有就退化成列表页。
      const viaDir = await fetch(`${base}/devtools-files/html/${SESSION}/sub`)
      assert.match(await viaDir.text(), /page\.html/, '没有 index.html 时应该给列表页')

      // 非 HTML → 纯文本渲染，且转义。
      const text = await fetch(`${base}/devtools-files/html/${SESSION}/note.txt`)
      assert.match(text.headers.get('content-type') ?? '', /^text\/html/)
      assert.match(await text.text(), /<pre>plain<\/pre>/)
    })
  })
})

test('HTML 目录没有 index.html 时给列表页，且文件名被转义', async () => {
  await withWorkspace({ 'assets/a&b.png': 'x', 'assets/plain.css': 'y' }, async (root) => {
    await withRoutes(root, {}, async (base) => {
      const listing = await fetch(`${base}/devtools-files/html/${SESSION}/assets`)
      assert.equal(listing.status, 200)
      const body = await listing.text()
      assert.match(body, /a&amp;b\.png/, '文件名里的 & 必须转义')
      assert.match(body, /plain\.css/)
    })
  })
})

test('★ 懒加载块只发白名单里的名字（脚本 + FortuneSheet 样式）', async () => {
  await withWorkspace({}, async (root) => {
    await withRoutes(root, {}, async (base) => {
      for (const name of ['../../package.json', 'client.js', 'chunk-mermaid.js.map', 'nope.js']) {
        const response = await fetch(`${base}/devtools-files/bundle/${name}`)
        assert.equal(response.status, 404, `${name} 不该被发出去`)
      }
      // 白名单里的名字：产物存在就 200，类型是 JS。
      const ok = await fetch(`${base}/devtools-files/bundle/chunk-mermaid.js`)
      if (ok.status === 200) {
        assert.match(ok.headers.get('content-type') ?? '', /javascript/)
        assert.equal(ok.headers.get('cache-control'), 'no-cache')
      } else {
        assert.equal(ok.status, 404, '产物没构建时才允许 404')
      }
      // 表格分块 + FortuneSheet 样式走同一条路由；CSS 必须是 text/css。
      for (const name of ['chunk-sheet.js', 'fortune-sheet.css']) {
        const response = await fetch(`${base}/devtools-files/bundle/${name}`)
        if (response.status === 200) {
          assert.match(
            response.headers.get('content-type') ?? '',
            name.endsWith('.css') ? /text\/css/ : /javascript/,
            `${name} 的类型不对`,
          )
        } else {
          assert.equal(response.status, 404, `${name} 产物没构建时才允许 404`)
        }
      }
    })
  })
})

test('上传：原子落盘、拒绝多段名字、拒绝跨站', async () => {
  await withWorkspace({}, async (root) => {
    await withRoutes(root, {}, async (base) => {
      const upload = await fetch(`${base}/devtools-files/upload?session=${SESSION}&dir=&name=b.txt`, {
        method: 'POST',
        body: 'uploaded',
      })
      assert.equal(upload.status, 200)
      assert.deepEqual(await upload.json(), { path: 'b.txt', bytes: 8 })
      assert.equal(await readFile(join(root, 'b.txt'), 'utf8'), 'uploaded')

      // 名字必须是单段：`../x` / `a/b` 都拒。
      for (const name of ['../evil.txt', 'a/b.txt', '..', '']) {
        const response = await fetch(
          `${base}/devtools-files/upload?session=${SESSION}&dir=&name=${encodeURIComponent(name)}`,
          { method: 'POST', body: 'x' },
        )
        assert.equal(response.status, 400, `${name} 应该被拒绝`)
      }
      // 跨站请求拒绝（沙箱 iframe 不会 POST 到这里，所以不会误伤预览）。
      const crossSite = await rawStatus(`${base}/devtools-files/upload?session=${SESSION}&name=c.txt`, {
        method: 'POST',
        headers: { 'sec-fetch-site': 'cross-site', 'content-length': '1' },
        body: 'x',
      })
      assert.equal(crossSite, 403)
      // 而且失败的请求没有在目录里留下半个文件。
      const leftovers = (await (await import('node:fs/promises')).readdir(root)).filter((n) => n.includes('dsh-upload-'))
      assert.deepEqual(leftovers, [], '临时文件没清干净')
    })
  })
})

test('★ 上传：目标目录不存在时**自动建出来**（拖一个文件夹进来就是这条路）', async () => {
  /*
   * 用户实拍：拖一个叫 `app` 的文件夹到 `python` 上，
   *   `ENOENT: no such file or directory, open '…/python/app/Screenshot….png.dsh-upload-…'`
   * —— 客户端按 `<落点>/<文件夹名>/…` 传文件，那个文件夹宿主从来没建过。
   * 这条守的是"上传这个动作本身把目录树补齐"，而不是让用户先去手建目录。
   */
  await withWorkspace({}, async (root) => {
    await withRoutes(root, {}, async (base) => {
      const nested = await fetch(
        `${base}/devtools-files/upload?session=${SESSION}&dir=${encodeURIComponent('python/app')}&name=${encodeURIComponent('截图.png')}`,
        { method: 'POST', body: 'png-bytes' },
      )
      assert.equal(nested.status, 200)
      assert.deepEqual(await nested.json(), { path: 'python/app/截图.png', bytes: 9 })
      assert.equal(await readFile(join(root, 'python/app/截图.png'), 'utf8'), 'png-bytes')

      // 多级子目录（拖进来的目录可以自带嵌套）也一样。
      const deep = await fetch(
        `${base}/devtools-files/upload?session=${SESSION}&dir=${encodeURIComponent('a/b/c')}&name=x.txt`,
        { method: 'POST', body: 'x' },
      )
      assert.equal(deep.status, 200)
      assert.equal(await readFile(join(root, 'a/b/c/x.txt'), 'utf8'), 'x')
    })
  })
})

// ── ⑤ 存活探针（GET /__dsh_remote/health）────────────────────────────────────
//
// 这条路由是**跨仓库契约**：dsh-electron / dsh-mobile 按它做「dsh 到底在不在
// 运行」的确定性判定（代替 `ps` / 端口枚举 / 远端探测脚本那套在 macOS 上经常
// 判不出来的东西）。协议写死在客户端，所以这里钉两件事：
//   · 客户端按协议调（GET + 回环 Host + X-DSH-Remote: 1）一定 200 且字段齐全；
//   · 任何别的调法都看不出这条路由存在（统一 404，不泄漏信息）。

/** 探针请求必须带的头。 */
const HEALTH_HEADERS = { 'x-dsh-remote': '1' }

/**
 * 起一条只挂存活探针的路由 + 真 http server，跑一段测试再收摊。
 *
 * @param options - {@link fakeContext} 的行为开关（`host` 等）。
 * @param run - 收到 base URL 和 `{ dispose, registered }`。
 */
async function withHealth(options, run) {
  const { ctx, registered } = fakeContext(process.cwd(), options)
  const dispose = registerHealthRoute(ctx)
  const server = await serve(registered)
  try {
    await run(server.url, { dispose, registered })
  } finally {
    await server.close()
    dispose()
  }
}

test('★ health：GET /__dsh_remote/health 返回 200 + 协议约定的六个字段', async () => {
  await withHealth({}, async (base) => {
    const response = await fetch(`${base}/__dsh_remote/health`, { headers: HEALTH_HEADERS })
    assert.equal(response.status, 200)
    assert.match(response.headers.get('content-type') ?? '', /^application\/json/)
    assert.equal(response.headers.get('cache-control'), 'no-store', '存活状态随时会变，不能缓存')

    const body = await response.json()
    // 字段集合就是契约那六个 —— 多一个字段就多一处客户端解析不到的东西。
    assert.deepEqual(
      Object.keys(body).sort(),
      ['heartbeatAt', 'ok', 'pid', 'pluginVersion', 'startedAt', 'uptimeMs'].sort(),
    )
    assert.equal(body.ok, true)
    assert.equal(body.pid, process.pid)
    assert.equal(typeof body.pid, 'number')
    assert.equal(typeof body.startedAt, 'string')
    assert.ok(!Number.isNaN(Date.parse(body.startedAt)), 'startedAt 必须是可解析的 ISO 时间')
    assert.equal(typeof body.uptimeMs, 'number')
    assert.ok(body.uptimeMs >= 0)
    assert.equal(typeof body.pluginVersion, 'string')
    assert.ok(body.pluginVersion.length > 0, 'pluginVersion 不能是空串')
    assert.equal(typeof body.heartbeatAt, 'string')
    assert.ok(!Number.isNaN(Date.parse(body.heartbeatAt)), 'heartbeatAt 必须是可解析的 ISO 时间')

    // 三个时间字段必须自洽：startedAt + uptimeMs ≈ now，heartbeatAt ≈ now。
    const now = Date.now()
    assert.ok(
      Math.abs(now - body.uptimeMs - Date.parse(body.startedAt)) < 2_000,
      'startedAt 必须真的是进程启动时刻（startedAt + uptimeMs 应该接近当前时间）',
    )
    assert.ok(Math.abs(now - Date.parse(body.heartbeatAt)) < 2_000, 'heartbeatAt 应该是响应时刻')

    // 不泄漏敏感信息：响应里不能出现 token / secret / password 这类字眼。
    const text = JSON.stringify(body)
    assert.doesNotMatch(text, /token|secret|password|authorization/i)

    // ★ 同一个进程的两次探针：pid / startedAt 必须**稳定**。客户端会把它写进
    //   lastKnown，漂移几毫秒就会被误判成「重启过」。
    const again = await (await fetch(`${base}/__dsh_remote/health`, { headers: HEALTH_HEADERS })).json()
    assert.equal(again.pid, body.pid)
    assert.equal(again.startedAt, body.startedAt, 'startedAt 每次请求现算会漂移 —— 客户端会误判重启')
    assert.ok(Date.parse(again.heartbeatAt) >= Date.parse(body.heartbeatAt), 'heartbeatAt 应该随时间前进')
    assert.ok(again.uptimeMs >= body.uptimeMs)
  })
})

test('★ health：Host 不是回环就 404（DNS rebinding 围栏，且不泄漏路由存在）', async () => {
  await withHealth({}, async (base) => {
    const port = new URL(base).port
    const status = await rawStatus(`${base}/__dsh_remote/health`, {
      headers: { host: `evil.example.com:${port}`, ...HEALTH_HEADERS },
    })
    assert.equal(status, 404, '非回环 Host 必须被 trusted() 挡掉')
  })
})

test('★ health：非 GET 一律 404', async () => {
  await withHealth({}, async (base) => {
    for (const method of ['POST', 'PUT', 'DELETE', 'PATCH', 'HEAD']) {
      const status = await rawStatus(`${base}/__dsh_remote/health`, {
        method,
        headers: HEALTH_HEADERS,
      })
      assert.equal(status, 404, `${method} 不该被放行（协议只有 GET）`)
    }
  })
})

test('★ health：不带 X-DSH-Remote 就 404（浏览器随手打开也看不出这里有路由）', async () => {
  await withHealth({}, async (base) => {
    const response = await fetch(`${base}/__dsh_remote/health`)
    assert.equal(response.status, 404)
    // 拒绝时也不该回 JSON 或任何提示"这里有条 health 路由"的东西。
    assert.doesNotMatch(await response.text(), /health|ok|pid/i)
  })
})

test('★ health：注册对象显式 auth: "anonymous"（0.3 宿主默认 required 会 401 掉无 Cookie 客户端）', async () => {
  const { ctx, registered } = fakeContext(process.cwd(), {})
  const dispose = registerHealthRoute(ctx)
  try {
    const route = registered.find((entry) => entry.path === '/__dsh_remote/health')
    assert.ok(route !== undefined, 'health 路由已注册')
    assert.equal(route.auth, 'anonymous', '围栏在 handler 里，宿主认证必须显式匿名')
  } finally {
    dispose()
  }
})

test('★ 浏览器文件路由不设 auth：0.3 宿主仍按默认 required 保护文件面', async () => {
  const { ctx, registered } = fakeContext(process.cwd(), {})
  const dispose = registerRoutes(ctx, createDeclarationIndex())
  try {
    const paths = registered.map((entry) => entry.path)
    assert.ok(paths.includes('/devtools-files/file'), '文件路由已注册')
    for (const entry of registered) {
      assert.equal(Object.hasOwn(entry, 'auth'), false, `${entry.path} 不该显式声明 auth`)
      assert.equal(entry.auth, undefined, `${entry.path} 必须留在 0.3 的默认 required`)
    }
  } finally {
    dispose()
  }
})

test('★ health：卸载后路由消失（404）', async () => {
  const { ctx, registered } = fakeContext(process.cwd(), {})
  const dispose = registerHealthRoute(ctx)
  const server = await serve(registered)
  try {
    const base = server.url
    assert.equal((await fetch(`${base}/__dsh_remote/health`, { headers: HEALTH_HEADERS })).status, 200)
    dispose()
    assert.deepEqual(registered, [], '卸载后 webServer 里不该还留着这条路由')
    assert.equal(
      (await fetch(`${base}/__dsh_remote/health`, { headers: HEALTH_HEADERS })).status,
      404,
      'disposer 没把路由摘掉',
    )
  } finally {
    await server.close()
    dispose()
  }
})

test('★ health：apply() 里用 ctx.effect 挂载，卸载时摘掉（文件组件 enabled=false 也挂）', async () => {
  // 这一条钉的是**装配**，不是 handler：路由必须由 `ctx.effect(...)` 持有，
  // 否则插件 reload / 卸载时 webServer 里会留下一条指向已死上下文的 handler。
  const { apply } = await import('../lib/index.js')
  const registered = []
  const disposers = []
  const ctx = {
    webServer: {
      host: '127.0.0.1',
      register(entry) {
        registered.push(entry)
        const dispose = () => {
          const at = registered.indexOf(entry)
          if (at !== -1) registered.splice(at, 1)
        }
        disposers.push(dispose)
        return dispose
      },
    },
    logger: () => ({ info() {}, warn() {}, debug() {} }),
    plugin() {},
    effect(factory) {
      const dispose = factory()
      disposers.push(dispose)
      return dispose
    },
  }
  apply(ctx, {
    logLevel: 'silent',
    enabled: false,
    panel: true,
    maxEditableBytes: 1,
    pageBytes: 1,
    uploadMaxBytes: 1,
    htmlPreview: true,
    wordWrap: true,
    previewMode: 'auto',
  })
  // 文件服务与四条文件路由都不挂（enabled=false），**只有存活探针挂** ——
  // 探针答的是"这个 dsh 进程活着吗"，和文件功能无关，不该被这个开关关掉。
  assert.deepEqual(
    registered.map((entry) => entry.path),
    ['/__dsh_remote/health'],
  )
  assert.equal(registered[0].auth, 'anonymous', '经 apply() 挂上的探针同样必须显式匿名')
  for (const dispose of disposers) dispose()
  assert.deepEqual(registered, [], 'effect 的 disposer 没把探针路由摘掉')
})

/**
 * 发一个原始请求，只取状态码。
 *
 * `fetch` 不允许改 `Host` / `sec-fetch-site`，围栏相关的断言只能走底层。
 *
 * @param url - 完整 URL。
 * @param options - 覆盖项。
 * @returns 状态码。
 */
async function rawStatus(url, options = {}) {
  const { request } = await import('node:http')
  return new Promise((done, fail) => {
    const req = request(url, { method: options.method ?? 'GET', headers: options.headers ?? {} }, (res) => {
      res.resume()
      res.on('end', () => done(res.statusCode ?? 0))
    })
    req.on('error', fail)
    if (options.body !== undefined) req.write(options.body)
    req.end()
  })
}

// ─────────────────────────── 全文查找（Ctrl+Shift+F） ───────────────────────────

test('★ 全文查找：按行返回、smart case、跳过 node_modules、limit 截断', async () => {
  await withWorkspace(
    {
      'a.txt': 'alpha\nneedle one\nNeedle two\n',
      'src/b.java': 'class B { String s = "needle"; }\n',
      // 被跳过的目录：里面的命中不该出现在结果里。
      'node_modules/pkg/hit.txt': 'needle in dependency\n',
      // 二进制（含 NUL）应当被 readText 拒绝后静默跳过。
      'bin.dat': 'needle\u0000\u0000',
    },
    async (root) => {
      await withRoutes(root, {}, async (base) => {
        const search = await fetch(`${base}/devtools-files/search?session=${SESSION}&q=needle`)
        assert.equal(search.status, 200)
        const payload = await search.json()
        const paths = payload.matches.map((match) => match.path)
        assert.ok(paths.includes('a.txt'), 'a.txt 里的 needle 没被搜到')
        assert.ok(paths.includes('src/b.java'), '嵌套目录里的文件没被搜到')
        assert.ok(
          !paths.some((path) => path.startsWith('node_modules/')),
          'node_modules 没被跳过 —— 搜索会被依赖目录拖死',
        )
        assert.ok(!paths.includes('bin.dat'), '二进制文件不该出结果')
        // 行号/列号是 1-based，预览是那一行的内容。
        const first = payload.matches.find((match) => match.path === 'a.txt')
        assert.equal(first.line, 2)
        assert.equal(first.column, 1)
        assert.equal(first.preview, 'needle one')
        assert.equal(payload.complete, true)

        // smart case：查询里有大写 → 只命中 `Needle` 那次。
        const sensitive = await (
          await fetch(`${base}/devtools-files/search?session=${SESSION}&q=Needle`)
        ).json()
        assert.equal(sensitive.matches.length, 1, 'smart case 没生效')
        assert.equal(sensitive.matches[0].line, 3)

        // limit 到上限：结果被截断，标记翻转。
        const limited = await (
          await fetch(`${base}/devtools-files/search?session=${SESSION}&q=needle&limit=1`)
        ).json()
        assert.equal(limited.matches.length, 1)
        assert.equal(limited.truncated, true)

        // 空查询 / 超长查询 → 400（不是 500，也不是把整个工作区扫一遍）。
        assert.equal((await fetch(`${base}/devtools-files/search?session=${SESSION}&q=`)).status, 400)
        assert.equal(
          (await fetch(`${base}/devtools-files/search?session=${SESSION}&q=${'a'.repeat(201)}`)).status,
          400,
        )
      })
    },
  )
})

test('★ 全文查找：Host 不是回环一律 403（和 /file 同一道围栏）', async () => {
  await withWorkspace({ 'a.txt': 'needle' }, async (root) => {
    await withRoutes(root, {}, async (base) => {
      const port = new URL(base).port
      const status = await rawStatus(`${base}/devtools-files/search?session=${SESSION}&q=needle`, {
        headers: { host: `evil.example.com:${port}` },
      })
      assert.equal(status, 403)
    })
  })
})
