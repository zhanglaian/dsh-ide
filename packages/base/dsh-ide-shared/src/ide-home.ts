/**
 * IDE 自有数据根目录（**仅服务端**：依赖 `node:os` / `node:path`，客户端不要 import）。
 *
 * 默认根是 `~/.dsh/dshIDE`；`DSH_IDE_HOME` 可显式覆盖（trim 后非空即按给定值使用，
 * 绝对路径或其他路径都不改写）。IDE 的缓存统一放 `<IDE 数据根>/cache/` 下。
 *
 * 这里是路径规则的**单一事实来源**：工具链、语言服务、全局设置、语言平台设置、
 * 调试浏览器 profile 等生产代码都从这里取默认根，避免各处各写一份。
 */
import { homedir } from 'node:os'
import { join } from 'node:path'

/** 显式覆盖 IDE 数据根的环境变量名。 */
export const IDE_HOME_ENV = 'DSH_IDE_HOME'

/**
 * 由注入的用户主目录求 IDE 数据根。
 *
 * 环境变量 `DSH_IDE_HOME` 非空（trim 后）时优先，原样使用其值；否则为
 * `<home>/.dsh/dshIDE`。
 * @param home - 用户主目录（调用方给出；`defaultIdeHomeDir` 用 `os.homedir()`）。
 * @param env - 环境变量快照；缺省 `process.env`。
 * @returns IDE 数据根目录。
 */
export function ideHomeDirOf(
  home: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  const override = env[IDE_HOME_ENV]?.trim()
  if (override !== undefined && override !== '') return override
  return join(home, '.dsh', 'dshIDE')
}

/**
 * 默认 IDE 数据根（用户主目录取 `os.homedir()`）。
 * @param env - 环境变量快照；缺省 `process.env`。
 * @returns IDE 数据根目录。
 */
export function defaultIdeHomeDir(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  return ideHomeDirOf(homedir(), env)
}

/**
 * 由注入的用户主目录求 IDE 专属缓存根（`<IDE 数据根>/cache`）。
 * @param home - 用户主目录。
 * @param env - 环境变量快照；缺省 `process.env`。
 * @returns IDE 缓存根目录。
 */
export function ideCacheDirOf(
  home: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  return join(ideHomeDirOf(home, env), 'cache')
}

/**
 * 默认 IDE 专属缓存根（用户主目录取 `os.homedir()`）。
 * @param env - 环境变量快照；缺省 `process.env`。
 * @returns IDE 缓存根目录。
 */
export function defaultIdeCacheDir(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  return ideCacheDirOf(homedir(), env)
}
