/**
 * **Java 锚点 → 运行配置**（票 12 从 runs 搬进 lang-java；票 10 改走构建端口）。
 *
 * 验收判据（票 10）：
 * - 没有构建工具（没有端口）→ 普通 main 单文件直跑（`via: 'source'`）、Spring Boot
 *   引用可读拒绝；
 * - 有构建端口 → 「文件属于哪个构建单元」只经 `unitForFile`，命中则配置的
 *   `module` 就是 `BuildUnit.dir`（与今天 Maven 的模块语义一致）；
 * - 端口说"不属于任何单元" → 退回单文件路径（不自己读构建文件猜）；
 * - 主类识别、没有入口点等行为与票 12 一致。
 *
 * 这里用**假构建端口**（不走真构建工具）：锚点只消费 `unitForFile`。
 */
import assert from 'node:assert/strict'

const { materializeJavaAnchor } = await import('../lib/materialize.js')

let passed = 0
let failed = 0
/**
 * 跑一条断言（可异步）。
 * @param name - 断言名。
 * @param fn - 断言体。
 */
async function check(name, fn) {
  try {
    await fn()
    passed += 1
    process.stdout.write(`  ✓ ${name}\n`)
  } catch (error) {
    failed += 1
    process.stdout.write(`  ✗ ${name}\n      ${error.message}\n`)
  }
}

/** 一个最小构建单元（`BuildUnit` 形状；锚点只读 `dir`）。 */
function unit(dir, extra = {}) {
  return {
    id: `unit:${dir}`,
    dir,
    name: dir === '' ? 'root' : dir,
    kind: dir === '' ? 'project' : 'module',
    sourceRoots: [],
    outputDirs: [],
    resourceDirs: [],
    ...extra,
  }
}

/**
 * 假构建端口：`unitForFile` 由用例注入；其它成员锚点用不到。
 * @param {(ctx: object, file: string) => Promise<object | undefined>} unitForFile - 文件→单元。
 */
function fakeBuildPort(unitForFile) {
  return {
    async projectModel() {
      return { units: [], warnings: [] }
    },
    unitForFile,
    async classpath() {
      return { entries: [], warnings: [] }
    },
    async compile() {
      return { ok: true, ms: 0 }
    },
  }
}

/**
 * 模拟 Maven 适配器的「最长前缀 + 根单元兜底」语义（与 contribution.ts 同一规则）。
 * @param modules - 子模块目录（根单元 '' 自动补上）。
 */
function mavenLikePort(modules) {
  const units = [unit(''), ...modules.map((dir) => unit(dir))]
  return fakeBuildPort(async (_ctx, file) => {
    const dir = file.replaceAll('\\', '/').split('/').slice(0, -1).join('/')
    let best
    for (const candidate of units) {
      if (candidate.dir === '') {
        best ??= candidate
        continue
      }
      if (dir === candidate.dir || dir.startsWith(`${candidate.dir}/`)) {
        if (best === undefined || candidate.dir.length > best.dir.length) best = candidate
      }
    }
    return best
  })
}

const MAIN_JAVA = `package com.shop.order;

import org.springframework.boot.SpringApplication;

@SpringBootApplication
public class OrderServiceApplication {
    public static void main(String[] args) {
        SpringApplication.run(OrderServiceApplication.class, args);
    }
}
`

const PLAIN_JAVA = `package com.shop.tool;

public class Tool {
    public static void main(String[] args) {
        System.out.println("hi");
    }
}
`

const NOT_RUNNABLE = `package com.shop.tool;

public final class Util {
    private Util() {}
    public static int add(int a, int b) { return a + b; }
}
`

const FILE = 'order-service/src/main/java/com/shop/order/OrderServiceApplication.java'

/**
 * 调一次 materialize（默认：Maven 工程 = 根 + order-service 两个单元）。
 * @param over - 覆盖项（传 `build: undefined` 可测"没有构建工具"）。
 * @param port - 构建端口；缺省用 `mavenLikePort(['order-service'])`。
 */
async function run(over = {}, port = mavenLikePort(['order-service'])) {
  return materializeJavaAnchor({
    root: '/fake',
    file: FILE,
    want: 'java',
    text: MAIN_JAVA,
    platform: 'linux',
    now: 1_700_000_000_000,
    ...(port === undefined ? {} : { build: port }),
    ...over,
  })
}

process.stdout.write('\n── 锚点 → 配置（与票 11 之前一致） ──\n')

await check('★ Spring Boot 锚点默认 via:java（ADR-0002：不再是 mvn spring-boot:run）', async () => {
  const result = await run()
  assert.equal(result.ok, true, result.reason)
  assert.equal(result.config.kind, 'spring-boot')
  assert.equal(result.config.name, 'OrderServiceApplication')
  assert.equal(result.config.run.via, 'java', 'Spring Boot 默认必须走 java + classpath（能热更新/调试）')
  assert.deepEqual(result.config.run.argv, [], 'via java 的 argv 留空，classpath 启动时由宿主解析')
  assert.match(result.config.run.display, /java -cp/)
  assert.doesNotMatch(result.config.run.display, /spring-boot:run/, '默认配置里不该再出现 mvn spring-boot:run')
  assert.equal(result.config.run.module, 'order-service')
  assert.equal(result.config.origin, 'gutter')
  assert.equal(result.config.anchor.mainClass, 'com.shop.order.OrderServiceApplication')
  assert.equal(result.config.cwd, '')
  assert.equal(result.config.port.mode, 'auto')
})

await check('普通 main → java-application（via java，argv 留空、启动时算 classpath）', async () => {
  const result = await run({
    file: 'order-service/src/main/java/com/shop/tool/Tool.java',
    text: PLAIN_JAVA,
  })
  assert.equal(result.ok, true, result.reason)
  assert.equal(result.config.kind, 'java-application')
  assert.equal(result.config.run.via, 'java')
  assert.deepEqual(result.config.run.argv, [])
  assert.match(result.config.run.display, /com\.shop\.tool\.Tool/)
})

await check('端口给的根单元覆盖文件 → 落到根单元（module 省略，与今天一致）', async () => {
  // Maven 适配器的 `unitForFile` 有根单元兜底：任何工作区内文件都至少落在根单元。
  const result = await run({ file: 'web/src/Foo.java', text: PLAIN_JAVA })
  assert.equal(result.ok, true, '根模块兜底：没有子模块覆盖时按根模块建配置（与旧行为一致）')
  assert.equal(result.config.run.module, undefined, '根模块不加 -pl')
})

await check('★ 没有构建工具（无端口）→ 单文件直跑（via source）', async () => {
  const result = await run({ file: 'test/demo.java', text: PLAIN_JAVA, build: undefined }, undefined)
  assert.equal(result.ok, true, result.reason)
  assert.equal(result.config.kind, 'java-application')
  assert.equal(result.config.run.via, 'source', '没有构建体系时走 source（java Foo.java）')
  assert.deepEqual(result.config.run.argv, [], 'argv 启动时才算（可执行文件来自工具链）')
  assert.equal(result.config.run.module, undefined, '单文件不属于任何模块')
  assert.match(result.config.run.display, /^java /)
  assert.equal(result.config.anchor.mainClass, 'com.shop.tool.Tool')
})

await check('★ 没有构建工具的 Spring Boot 应用 → 拒绝并说清为什么', async () => {
  const result = await run({ file: 'src/App.java', text: MAIN_JAVA, build: undefined }, undefined)
  assert.equal(result.ok, false)
  assert.match(result.reason, /needs build-system support/u)
})

await check('★ 有构建工具、但端口说文件不属于任何单元 → 普通 main 退回单文件', async () => {
  const port = fakeBuildPort(async () => undefined)
  const result = await run({ file: 'scripts/Demo.java', text: PLAIN_JAVA }, port)
  assert.equal(result.ok, true, result.reason)
  assert.equal(result.config.run.via, 'source', '端口未命中 = 没有构建单元，走单文件')
  assert.equal(result.config.run.module, undefined)
})

await check('★ 有构建工具、但 Spring Boot 文件不属于任何单元 → 拒绝（不能凭空起）', async () => {
  const port = fakeBuildPort(async () => undefined)
  const result = await run({ file: 'scripts/App.java', text: MAIN_JAVA }, port)
  assert.equal(result.ok, false)
  assert.match(result.reason, /needs build-system support/u)
})

await check('★ 假构建单元：配置的 module 就是端口给的 BuildUnit.dir（票 10 验收）', async () => {
  const port = fakeBuildPort(async (_ctx, file) => (file.startsWith('fake-flat/') ? unit('fake-flat') : undefined))
  const result = await run({ file: 'fake-flat/src/Tool.java', text: PLAIN_JAVA }, port)
  assert.equal(result.ok, true, result.reason)
  assert.equal(result.config.run.via, 'java')
  assert.equal(result.config.run.module, 'fake-flat', 'module 来自端口，不来自构建文件解析')
})

await check('★ 主类认 `public class` 而不是文件名（demo.java 里是 Demo2）', async () => {
  const text = `public class Demo2 {
    public static void main(String[] args) { System.out.println("hi"); }
}
`
  const result = await run({ file: 'test/demo.java', text }, { 'test/demo.java': text })
  assert.equal(result.ok, true, result.reason)
  assert.equal(result.config.anchor.mainClass, 'Demo2', '文件名 demo.java 不是类名')
  assert.equal(result.config.name, 'Demo2')
})

await check('文件里没有可运行入口：拒绝', async () => {
  const result = await run({ text: NOT_RUNNABLE })
  assert.equal(result.ok, false)
  assert.match(result.reason, /no runnable entry/)
})

process.stdout.write(`\n结果：${String(passed)} passed, ${String(failed)} failed\n`)
if (failed > 0) process.exitCode = 1
