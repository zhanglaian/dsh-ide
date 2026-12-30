// 两个组件包的「对称性」回归。
//
// 拆包最阴的失败模式不是报错，而是**两个包长歪了**：
// `dsh-ide-runs` 里写了 `if (config.enabled) { ctx.plugin(...) }`，
// `dsh-ide-git` 里漏了 —— 日志照样打 `enabled=false`，服务却照挂，
// 配置变成摆设，而且**没有任何测试会红**。（拆包时真的漏过一次，这个文件就是
// 那次漏掉的补丁。）
//
// 这里用源码级断言钉住两个入口的形状一致：它们唯一的差别应该只有"名字"。
//
// 2026-11-19（`87b0d13`）之前，两个入口都在**根上**声明 `inject = ['typert','tools']`。
// 现在依赖下沉了：服务类自己 `static inject`，工具层用 `ctx.inject([...])` 嵌套作用域。
// 根级注入会把整个插件的生命周期绑到服务实例上（Cordis fiber epoch 含 uid），
// `typert` 启动期换实例 → 插件 unload+reload → `RunsService` 卸载路径上的
// `registry.stopAll()` 杀掉正在跑的应用。这条守卫现在反过来钉住「根上不许加回去」。
import { readFileSync } from 'node:fs'
import assert from 'node:assert/strict'
import test from 'node:test'
import { packagePathOf } from './packages.mjs'

const root = new URL('../', import.meta.url)
const COMPONENTS = ['dsh-ide-git', 'dsh-ide-runs']

/**
 * 读一个组件包的源码。
 * @param name - 包名。
 * @param file - 包内相对路径。
 * @returns 文件内容。
 */
function sourceOf(name, file) {
  return readFileSync(new URL(`packages/${packagePathOf(name)}/${file}`, root), 'utf8')
}

/**
 * 去掉注释。
 *
 * ⚠️ 必须去掉：这些文件里**注释本身就在讲这些反例**
 * （"不能自己 `new GitService(...)` 图省事"），不去注释的断言会被自己的文档绊倒。
 * @param source - 源码。
 * @returns 只剩代码的文本。
 */
function codeOf(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
}

test('两个入口都叫自己包名的短名（去 scope），且根上不声明 typert / tools', () => {
  for (const name of COMPONENTS) {
    const source = sourceOf(name, 'src/index.ts')
    // ⚠️ 这里比的是**目录名**（= 发布包名去掉 scope 的那一段）。
    // 平台不要求插件导出的 `name` 等于包名 —— 第三方参考 `dsh-remote-dirpicker`
    // 的包名是 `dsh-remote-dirpicker`、导出的 name 是 `remote-dir-picker`。
    // 我们保留短名：日志里读得出来是谁，而且不必跟着 scope 走。
    assert.match(source, new RegExp(`export const name = '${name}'`), `${name} 的 name 不等于包名的短名`)

    // 依赖下沉（`87b0d13`）之后根上**不再需要** inject；更关键的是不许把
    // `typert` / `tools` 加回去 —— 那会把整个插件绑到服务实例上（见文件头注释）。
    // 行为侧由 `test/plugin-entry-inject.test.mjs` 用真 Cordis 打一次实例抖动；
    // 这里是源码级快速闸门，不需要先 build。
    const code = codeOf(source)
    const rootInject = /export const inject\s*=\s*\[([^\]]*)\]/.exec(code)
    if (rootInject !== null) {
      for (const dependency of ['typert', 'tools']) {
        assert.doesNotMatch(
          rootInject[1],
          new RegExp(`['"]${dependency}['"]`),
          `${name} 把 ${dependency} 加回了根级 inject —— ` +
            '服务换实例会让整个插件（含 RunsService 的 stopAll）重载',
        )
      }
    }

    // 依赖没有消失，只是下沉了：服务类自己 `static inject = [...]`。
    // 两个包都要有人接住 `typert`，否则服务根本起不来（inject 缺声明时 ctx.typert 是 undefined）。
    const service = codeOf(sourceOf(name, 'src/service.ts'))
    assert.match(
      service,
      /static inject = \[[^\]]*'typert'[^\]]*\]/,
      `${name} 的服务没有自己声明 static inject —— 根上又不声明，typert 就没人接了`,
    )

    // Config 必须重新导出，loader 按行校验 config 时用的就是它。
    assert.match(source, /export \{ Config \}/, `${name} 没有导出 Config`)
  }
})

test('★ 两个入口都在建服务之前做了幂等提前返回（dshmarket 会重复 apply）', () => {
  for (const name of COMPONENTS) {
    const code = codeOf(sourceOf(name, 'src/index.ts'))
    // 服务名 = 包名去掉 `dsh-ide-` 前缀（git / runs）。
    const service = name.replace('dsh-ide-', '')
    const earlyReturn = code.indexOf(`if (ctx.get('${service}') !== undefined) return`)
    // 现场：`dshmarket` 会给带客户端半的包再挂一条 `mkt-client--<包名>` 条目，
    // 那条条目解析到的还是宿主入口，`apply()` 会跑第二遍（服务多建一份）。
    assert.notEqual(earlyReturn, -1, `${name} 没有幂等守卫：重复 apply 会多建一份服务`)
    const firstPlugin = code.indexOf('ctx.plugin(')
    assert.notEqual(firstPlugin, -1, `${name} 里找不到 ctx.plugin(...)，守卫形状变了`)
    assert.ok(
      earlyReturn < firstPlugin,
      `${name} 的幂等提前返回必须在 ctx.plugin(...) 之前，否则服务已经建出来了`,
    )
  }
})

test('★ 两个入口都把 ctx.plugin 关在 `if (config.enabled)` 里', () => {
  for (const name of COMPONENTS) {
    const source = codeOf(sourceOf(name, 'src/index.ts'))
    const guarded = /if \(config\.enabled\) \{\s*\n\s*ctx\.plugin\(/.test(source)
    assert.ok(
      guarded,
      `${name} 的 ctx.plugin(...) 没有被 \`if (config.enabled)\` 包住 —— ` +
        '配置里的 enabled=false 会变成摆设（服务照挂，日志却打 enabled=false）',
    )
    // 反向：不许出现"没包住的 ctx.plugin"。
    const bare = /^\s{2}ctx\.plugin\(/m.test(source)
    assert.ok(!bare, `${name} 里有一处 ctx.plugin 不在 if (config.enabled) 里面`)
  }
})

test('★ 两个入口都把工具注册关在 `if (config.tools)` 里，而且挂在服务上', () => {
  for (const name of COMPONENTS) {
    const source = codeOf(sourceOf(name, 'src/index.ts'))
    assert.match(
      source,
      /if \(config\.tools\) \{\s*\n\s*ctx\.inject\(\['/,
      `${name} 的工具注册没有关在 if (config.tools) 里`,
    )
    // `ctx.inject(['<服务>', 'tools'], scope => register(scope, scope.<服务>))` —— 挂在服务上，
    // 不能自己 new（那样服务会绑到根上下文，卸载时收不回来）。
    // 依赖下沉后数组里多了 `'tools'`（工具注册表也只在这一层要），所以两个包都是
    // `['<服务>', 'tools']`；注册函数必须拿 `scope.<同名服务>`，写串了服务就错位。
    assert.match(
      source,
      /ctx\.inject\(\['([a-z]+)', 'tools'\], \(scope\) => \{\s*\n\s*register\w+\(scope, scope\.\1\)/,
      `${name} 的工具没挂在服务上（应为 ctx.inject(['<服务>', 'tools'], scope => register(scope, scope.<服务>))）`,
    )
    assert.doesNotMatch(source, /new (Git|Runs)Service\(/, `${name} 自己 new 了服务`)
  }
})

test('两个入口都打了同一形状的 loaded 日志（重启后一眼看出谁装配了）', () => {
  for (const name of COMPONENTS) {
    const source = sourceOf(name, 'src/index.ts')
    assert.match(source, /loaded \(logLevel=\$\{config\.logLevel\}\): /, `${name} 的 loaded 日志形状不对`)
    assert.match(source, /enabled=\$\{String\(config\.enabled\)\}/, `${name} 的 loaded 日志没打 enabled`)
    assert.match(source, /createDevtoolsLog\(ctx, config\.logLevel\)/, `${name} 没建日志面`)
  }
})
