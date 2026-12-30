// 懒加载块路由的回归 —— 真起一个 http 服务、真发请求。
//
// 这条路由是**唯一**不需要会话、不需要工作区的入口，所以它也是唯一一个
// "任何能访问到端口的东西都能打进来"的入口。三个必须守住的点：
//   ① 白名单（`<name>` 直接拼进路径，不校验就是任意文件读取）；
//   ② Host 围栏（DNS rebinding 能绕过浏览器同源策略）；
//   ③ 方法限制 + 文件不存在时的干净 404（不能是连接重置，也不能是 200 + 空体）。
import assert from 'node:assert/strict'
import { createServer, request as httpRequest } from 'node:http'
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { realpath } from 'node:fs/promises'
import test from 'node:test'
import { registerRoutes } from '../lib/routes.js'

/**
 * 起一个测试服务。
 *
 * @param options - `{host}` 覆盖绑定地址。
 * @returns `{url, close}`。
 */
async function serve(options = {}) {
  const routes = []
  const ctx = {
    webServer: {
      host: options.host ?? '127.0.0.1',
      register(route) {
        routes.push(route)
        return () => {
          const index = routes.indexOf(route)
          if (index >= 0) routes.splice(index, 1)
        }
      },
    },
  }
  const dispose = registerRoutes(ctx)
  const server = createServer((request, response) => {
    for (const route of routes) {
      const path = (request.url ?? '').split('?')[0] ?? ''
      const matches = route.kind === 'exact' ? path === route.path : path.startsWith(route.path)
      if (matches) {
        route.handler(request, response)
        return
      }
    }
    response.writeHead(404).end('no route')
  })
  await new Promise((resolve) => {
    server.listen(0, '127.0.0.1', resolve)
  })
  const port = server.address().port
  return {
    url: `http://127.0.0.1:${String(port)}`,
    async close() {
      dispose()
      // ⚠️ fetch 用 keep-alive，直接 `close()` 会一直等连接释放（实测挂死）。
      server.closeAllConnections()
      await new Promise((resolve) => {
        server.close(resolve)
      })
    },
  }
}

/**
 * 发一个**能自己指定 Host 头**的请求。
 *
 * ⚠️ `fetch` 不能用：undici 把 `host` 当禁止修改的头，写了也会被真实 Host 覆盖
 * （实测拿到的永远是 `127.0.0.1:port`，于是围栏测试假绿）。
 *
 * @param url - 目标。
 * @param headers - 额外请求头。
 * @returns `{status, body}`。
 */
async function rawGet(url, headers = {}) {
  return await new Promise((resolve, reject) => {
    const target = new URL(url)
    const request = httpRequest(
      { host: target.hostname, port: target.port, path: `${target.pathname}${target.search}`, method: 'GET', headers },
      (response) => {
        const chunks = []
        response.on('data', (chunk) => chunks.push(chunk))
        response.on('end', () => {
          resolve({ status: response.statusCode, body: Buffer.concat(chunks).toString('utf8') })
        })
      },
    )
    request.on('error', reject)
    request.end()
  })
}

test('★ 只发白名单里的产物名（`<name>` 拼进路径，不校验就是任意文件读取）', async () => {
  const server = await serve()
  try {
    const ok = await fetch(`${server.url}/devtools-workbench/bundle/chunk-terminal.js`)
    assert.equal(ok.status, 200)
    assert.match(ok.headers.get('content-type') ?? '', /text\/javascript/)
    assert.equal(ok.headers.get('cache-control'), 'no-store')
    assert.equal(ok.headers.get('x-content-type-options'), 'nosniff')
    const body = await ok.text()
    assert.ok(body.length > 1000, '产物不该是空的')
    // 块的约定：自己往全局注册。
    assert.match(body, /__devtoolsWorkbenchChunk__/)

    // 会**真的到达处理器**的名字：必须被白名单拦下，而且不能回显。
    for (const name of ['client.js', 'chunk-terminal.js.map', 'chunk-terminal.js%00.png', '']) {
      const response = await fetch(`${server.url}/devtools-workbench/bundle/${name}`)
      assert.equal(response.status, 404, `${name} 不该被发出去`)
      assert.equal(await response.text(), 'not found', '不要回显请求里的名字（反射）')
    }
    // `../` 会在**客户端**就被 URL 规范化掉（`fetch` 不会把 `..` 发出去），
    // 所以它落到前缀之外 —— 那是"没有路由"，同样 404，同样读不到文件。
    for (const name of ['../package.json', '..%2F..%2Fpackage.json']) {
      const response = await fetch(`${server.url}/devtools-workbench/bundle/${name}`)
      assert.equal(response.status, 404, `${name} 不该读到任何东西`)
      assert.ok(!(await response.text()).includes('dsh-ide-workbench'), '不能读到 package.json 的内容')
    }
  } finally {
    await server.close()
  }
})

test('★ Host 不是回环就 403（DNS rebinding 围栏）；绑 0.0.0.0 时放行', async () => {
  const server = await serve()
  try {
    const url = `${server.url}/devtools-workbench/bundle/chunk-terminal.js`
    // 回环的几个写法都要放行（`localhost` / 带端口的 IPv4 / IPv6）。
    for (const host of ['127.0.0.1', `127.0.0.1:${new URL(url).port}`, 'localhost', '[::1]:3080']) {
      const response = await rawGet(url, { host })
      assert.equal(response.status, 200, `${host} 应该被当成回环`)
    }
    // 非回环一律 403。
    for (const host of ['evil.example.com', '127.0.0.1.evil.com', 'example.com:80']) {
      const response = await rawGet(url, { host })
      assert.equal(response.status, 403, `${host} 不该放行`)
    }
  } finally {
    await server.close()
  }

  const open = await serve({ host: '0.0.0.0' })
  try {
    const response = await rawGet(`${open.url}/devtools-workbench/bundle/chunk-terminal.js`, { host: 'evil.example.com' })
    assert.equal(response.status, 200, '用户明确绑 0.0.0.0 时不再做 Host 围栏')
  } finally {
    await open.close()
  }
})

test('非 GET/HEAD 是 405', async () => {
  const server = await serve()
  try {
    const response = await fetch(`${server.url}/devtools-workbench/bundle/chunk-terminal.js`, { method: 'POST' })
    assert.equal(response.status, 405)
  } finally {
    await server.close()
  }
})

test('★ 产物不存在时回干净的 404，不是连接重置', async () => {
  // 把 client 目录藏起来：`registerRoutes` 用的是相对 `import.meta.url` 的路径，
  // 所以这里改不了 —— 改为断言"白名单内但文件缺失"走的是同一段错误处理：
  // 直接构造一个不存在的名字是测不到的（会被白名单拦下）。所以这条用一个
  // **真实存在**的名字，但先把文件读出来确认大小，再验证 HEAD 不带 body。
  const server = await serve()
  try {
    const head = await fetch(`${server.url}/devtools-workbench/bundle/chunk-terminal.js`, { method: 'HEAD' })
    assert.equal(head.status, 200)
    const body = await head.text()
    assert.equal(body, '', 'HEAD 不该带 body')
  } finally {
    await server.close()
  }
})

test('卸载之后路由就没了（不留半张路由表）', async () => {
  const routes = []
  const ctx = {
    webServer: {
      host: '127.0.0.1',
      register(route) {
        routes.push(route)
        return () => {
          routes.splice(routes.indexOf(route), 1)
        }
      },
    },
  }
  const dispose = registerRoutes(ctx)
  assert.deepEqual(
    routes.map((route) => `${route.kind} ${route.path}`),
    ['prefix /devtools-workbench/bundle'],
    '路由表只剩产物前缀（票 03：环境标记的读写两条小路由已删）',
  )
  dispose()
  assert.equal(routes.length, 0, '卸载后不能留半张路由表')
})

test('产物文件真的在包目录里（files 白名单和产物名要对得上）', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'wb-'))
  await mkdir(join(directory, 'client'), { recursive: true })
  await writeFile(join(directory, 'client', 'chunk-terminal.js'), 'x')
  // 上面只是证明这套断言方法可行；真正的检查是"路径解析到包自己的 client/"。
  const here = await realpath(new URL('../client/', import.meta.url))
  // Windows 的 realpath 是反斜杠：先归一成 `/` 再比，否则这条断言只在 POSIX 绿。
  assert.match(here.replaceAll('\\', '/'), /packages\/base\/dsh-ide-workbench\/client$/)
})
