/**
 * 通用 package.json 脚本锚点的 re-export（实现是 `@zhangzhian/dsh-ide-shared/anchors`）。
 *
 * 宿主只在这里保留与语言无关的 npm-script 判据：npmConfig 材质化时用它找脚本名
 * 与行号；客户端内置的 npm-script detector 用同一份判据画 ▶。
 *
 * 具体语言的锚点（Java main / Python __main__ / TS / Node / Vue …）已经回到各自
 * 插件的包里，由 `ctx.devtoolsRunAnchors` + 客户端 detector 注册面贡献。
 */
export * from '@zhangzhian/dsh-ide-shared/anchors'
