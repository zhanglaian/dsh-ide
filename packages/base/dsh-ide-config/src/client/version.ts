/**
 * 这套插件的版本号（编译期常量）。
 *
 * ⚠️ 改版本时两处一起改：这里与 `packages/base/dsh-ide-config/package.json`。
 * 根守卫 `test/ide-config.test.mjs` 会逐字对账，忘了改就是一条红测试，而不是
 * 首页上悄悄少一个版本号。
 */
export const IDE_TOOLKIT_VERSION = '0.10.0'
