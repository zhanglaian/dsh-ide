// 平台 `dsh-client-ui-primitives` 在浏览器里是种子模块；本机 node_modules 那份
// 不带传递依赖（clsx 等），裸 Node 里 import 会直接 ERR_MODULE_NOT_FOUND，而
// SSR 测试只需要它的导出名存在。这里用 ESM loader 桩掉这一个说明符。
//
// 键盘映射设置页用了平台的搜索 / 关闭图标（与 IDE 配置顶栏同一套图标）。
// 用 register 而不是把 stub 写进每个文件，是为了让三个 keymap 测试只 import 一次。
import { register } from 'node:module'

/** 注册只导出用到的图标 / 文件类型占位的 primitives 桩。 */
export function stubPrimitives() {
  register(
    'data:text/javascript,' +
      encodeURIComponent(
        'export async function resolve(specifier, context, nextResolve) {\n' +
          "  if (specifier === '@deepseek-ai/dsh-client-ui-primitives') {\n" +
          "    return { url: 'data:text/javascript,' + encodeURIComponent('export const IconSearchOutlineRegular = () => null; export const IconCloseOutlineRegular = () => null; export const IconChevronRightOutlineMedium = () => null; export const FileTypeIcon = () => null'), shortCircuit: true }\n" +
          '  }\n' +
          '  return nextResolve(specifier, context)\n' +
          '}\n',
      ),
  )
}
