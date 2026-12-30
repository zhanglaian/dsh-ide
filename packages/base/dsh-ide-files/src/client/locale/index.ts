/**
 * 客户端文案的**装配点**：注册命名空间 + 给全包一个 `t()`。
 *
 * ## 为什么不给插件加语言设置项
 *
 * 语言由 DSH 统一管（设置 → 通用 → 语言），插件只注册字典、跟随 `ctx.locale`。
 * 所以这里没有偏好存储、没有 selector、没有配置项。
 *
 * ## 为什么 `t()` 是模块级的
 *
 * 文案出现在组件之外：页签标题（注册表里的 thunk）、纯函数里的错误串、
 * 状态模块里的提示。逐层传 `t` 得改掉几十个函数签名。
 *
 * 语言切换会刷新吗？会：`dsh-client-ui-renderer` 的每个 outlet 都
 * `useLocaleRevision(host.locale)`，本插件的 UI 全挂在槽 outlet 下面 ——
 * 切语言 → outlet 重渲染 → 子树重渲染 → 模块级 `t()` 重新取词。
 *
 * ⚠️ 但**别**把 `t()` 的结果缓存进模块级变量，那正是"切了语言还是旧词"的来源。
 *
 * ## 兜底
 *
 * `installLocale()` 没跑过（locale 服务缺席、或单测里直接 import 组件）时
 * `t()` 退回 `zh`。
 */
import type { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
// 宿主 0.2.2 起内置的另外六种语言：每个语言一个纯对象文件（键集与 zh 完全一致，
// 由生成脚本写入）。这里只做导入 / 键位对账 / 注册表，**不改译文**。
import { ja as jaDict } from './ja.js'
import { es as esDict } from './es.js'
import { fr as frDict } from './fr.js'
import { de as deDict } from './de.js'
import { ru as ruDict } from './ru.js'
import { pt as ptDict } from './pt.js'

/** 本插件在 locale 服务里占的命名空间。 */
export const NS = 'devtools-files'

/** 全部中文文案（也是键位联合的来源）。 */
export const zh = {
  // ── 侧边栏页签 ────────────────────────────────────────────────
  'tab.files': '文件',
  'tab.problems': '问题',
  'problems.count': '{errors} 个错误，{warnings} 个警告',
  'problems.noService': '语言服务不可用（未安装或未启动）',
  'problems.empty': '没有问题',
  'problems.loading': '正在读取诊断…',
  'problems.sources.filter': '按来源筛选',
  'problems.sources.all': '全部',
  'problems.sources.unattributed': '无来源',
  'problems.sources.empty': '所选来源没有问题',

  // ── 文件树 ────────────────────────────────────────────────────
  'tree.loading': '载入中…',
  'tree.empty': '这个目录是空的',
  'tree.error': '读不出这个目录',
  'tree.truncated': '条目太多，只显示了一部分',
  'tree.drop.root': '松手：上传到工作区根目录',
  'tree.drop.target': '松手：上传到 {path}',
  'tree.newFile': '新建文件',
  'tree.newFolder': '新建文件夹',
  'tree.rename': '重命名',
  'tree.delete': '删除',
  'tree.refresh': '刷新',
  'tree.collapseAll': '全部折叠',
  'tree.copyPath': '复制路径',
  'tree.copyRelativePath': '复制相对路径',
  'openwith.title': '在编辑器中打开',
  'tree.download': '下载',
  'tree.openPreview': '单击预览 · 双击固定',
  'tree.hint.blankSession': '内容区当前不可见（空白会话，或右栏全屏盖住了它），文件页签暂时打不开。文件仍可在下方预览里查看。',

  // ── 对话区文件页签 ────────────────────────────────────────────
  'view.files': '编辑器',
  'tab.close': '关闭',
  'tab.closeOthers': '关闭其它页签',
  'tab.closeRight': '关闭右侧页签',
  'tab.closeAll': '全部关闭',
  'tab.split': '向右分栏',
  'tab.splitClose': '关闭分栏',
  'tab.add': '新建分栏 / 在另一栏打开',
  'tab.openInRight': '在右栏打开',
  'tab.dropSplit': '松手在此分栏',
  'tab.dropMove': '松手移到这一栏',
  'tab.copyPath': '复制路径',
  'tab.copyRelPath': '复制相对路径',
  'tab.reload': '重新加载',

  // ── 编辑器 ────────────────────────────────────────────────────
  'editor.save': '保存',
  'editor.saving': '保存中…',
  'editor.saved': '已保存',
  'editor.unsaved': '未保存',
  'editor.wrap': '折行',
  'editor.noWrap': '不折行',
  'editor.discard': '放弃改动',
  'editor.reload': '从磁盘重新载入',
  'editor.dirty.title': '有未保存的改动',
  'editor.dirty.body': '关掉这个页签会丢掉未保存的改动。',
  'editor.dirty.save': '保存并关闭',
  'editor.dirty.saving': '保存中…',
  'editor.dirty.confirm': '丢弃并关闭',
  'editor.dirty.cancel': '继续编辑',
  'editor.move.sameLine': '同一行有多个成员，暂不支持移动',
  'editor.move.rollback': '移动会破坏 Java 语法，已取消',

  // ── 编辑器内查找 / 替换（Mod-F） ──────────────────────────────
  'editor.find.label': '在文件中查找',
  'editor.find.placeholder': '查找',
  'editor.find.replacePlaceholder': '替换',
  'editor.find.next': '下一个匹配项',
  'editor.find.previous': '上一个匹配项',
  'editor.find.close': '关闭查找',
  'editor.find.toggleReplace': '显示替换',
  'editor.find.matchCase': '区分大小写',
  'editor.find.wholeWord': '全字匹配',
  'editor.find.selectAll': '选中所有匹配项',
  'editor.find.regexp': '正则表达式',
  'editor.find.replace': '替换',
  'editor.find.replaceAll': '全部替换',
  'editor.find.noResults': '无结果',
  'editor.find.invalidRegexp': '正则无效',
  'editor.find.position': '第 {index} 个，共 {total} 个',
  'editor.find.matches': '共 {total} 个匹配',
  // CodeMirror 内置命令（跳到行 / 替换播报）的 phrase：键名是英文原文，值才是界面语言。
  'editor.find.phrase.gotoLine': '转到行',
  'editor.find.phrase.go': '转到',
  'editor.find.phrase.replacedMatches': '已替换 $ 处',
  'editor.find.phrase.replacedMatchOnLine': '已替换第 $ 行的匹配',
  'editor.find.phrase.currentMatch': '当前匹配',
  'editor.find.phrase.onLine': '所在行',
  // ── 键盘映射（票 01：命令表里的动作名） ─────────────────────────
  'keymap.editor.duplicateLine': '复制行或选区',
  'keymap.editor.deleteLine': '删除行',
  'keymap.editor.startNewLine': '新起一行',
  // 票 02 迁移进来的命令动作名（设置页 / 帮助文案用）。
  'keymap.editor.moveMemberUp': '上移成员',
  'keymap.editor.moveMemberDown': '下移成员',
  'keymap.editor.gotoSymbol': '转到类',
  'keymap.editor.gotoDeclaration': '转到声明',
  // 票 07：转到类型声明（Ctrl+Shift+B）。
  'keymap.editor.gotoTypeDeclaration': '转到类型声明',
  'keymap.editor.gotoImplementation': '转到实现',
  'keymap.editor.gotoReferences': '查找引用',
  'keymap.editor.fileStructure': '文件结构',
  'keymap.editor.navBack': '后退',
  'keymap.editor.navBackAlias': '后退（别名）',
  'keymap.editor.navForward': '前进',
  'keymap.editor.navForwardAlias': '前进（别名）',
  // 票 05：F2 / Shift+F2 诊断导航。
  'keymap.editor.nextProblem': '下一个问题',
  'keymap.editor.previousProblem': '上一个问题',
  // ── 键盘映射设置页（票 03：只读列表 / 搜索 / 状态徽标） ─────────────
  'keymap.tab': '键盘映射',
  'keymap.lede': '这里列出编辑器命令当前生效的键位、键从哪来、能不能按出来。点「改键」可录制新组合，也可以屏蔽或恢复默认；改动即时生效并保存在本地。',
  'keymap.group.editing': '编辑',
  'keymap.group.navigation': '导航',
  'keymap.group.search': '搜索',
  'keymap.group.run': '运行',
  'keymap.group.workbench': '工作台',
  'keymap.source.default': '默认',
  'keymap.source.override': '自定义',
  'keymap.source.blocked': '已屏蔽',
  'keymap.source.platform': '平台',
  'keymap.source.unbound': '未配置',
  'keymap.source.builtin': '编辑器内置',
  'keymap.unbound': '未绑定',
  'keymap.status.normal': '正常',
  'keymap.status.conflict': '与平台命令冲突',
  'keymap.status.conflict.title': '平台快捷键占用了同一个组合：{ids}',
  'keymap.status.reserved': '浏览器保留',
  'keymap.status.reserved.title': '这个组合在浏览器 / 系统里已被占用，页面可能收不到按键',
  'keymap.status.platform': '编辑器外归平台',
  'keymap.status.platform.title': '这条命令由平台快捷键服务执行，编辑器外也能用',
  'keymap.search.label': '搜索命令',
  'keymap.search.placeholder': '动作名、别名或键组合，例如「复制行」或 Ctrl+D',
  'keymap.search.hint': '可以按动作名、中文别名、英文别名或当前键组合筛选；Esc 清空。',
  'keymap.search.clear': '清空搜索',
  'keymap.search.noMatch.title': '没有匹配的命令',
  'keymap.search.noMatch.hint': '按动作名、中文 / 英文别名或键组合再试一次，例如「复制行」或「Ctrl+D」。',
  'keymap.search.noMatch.clear': '清空搜索，显示全部命令',
  'keymap.count': '共 {count} 条命令',
  'keymap.filteredCount': '匹配 {count} 条命令',
  'keymap.empty': '这个版本的命令表还是空的（升级后就会出现命令）。',
  'keymap.storage.unavailable': '读不到浏览器本地存储：这次显示的是默认键，自定义键位可能不完整。',
  'keymap.platform.unavailable': '平台快捷键服务不可用：冲突与浏览器保留状态暂时无法校验。',
  'keymap.keyboardHint': '在列表里用 ↑ / ↓ 移动，Home / End 跳到首尾；Tab 在搜索框和列表之间切换。',
  'keymap.hint': '键位来自命令表与 IDEA 模板；改键后编辑器里下一次按键就生效。冲突与浏览器保留只提示，不阻止你保存。',
  'keymap.action.edit': '改键',
  'keymap.action.edit.title': '按下想用的组合键来替换当前键',
  'keymap.action.clear': '清除（屏蔽）',
  'keymap.action.clear.title': '屏蔽后这个组合会被吞掉、什么都不执行',
  'keymap.action.reset': '恢复默认',
  'keymap.action.reset.title': '删掉这条自定义，回到 IDEA 模板的默认键',
  'keymap.action.resetAll': '全部恢复默认（{count} 项）',
  'keymap.action.resetAll.title': '清空全部覆盖与屏蔽，回到 IDEA 模板',
  'keymap.record.surface': '按下新的组合键',
  'keymap.record.waiting': '等待按键…',
  'keymap.record.current': '当前捕获：{keycap}',
  'keymap.record.hint': 'Esc 取消；Tab 切换到保存 / 取消按钮。',
  'keymap.record.save': '保存',
  'keymap.record.cancel': '取消',
  'keymap.record.modifierOnly': '只按修饰键不够，请再按一个普通键。',
  'keymap.record.altGraph': 'AltGraph 是输入法组合键，不能作为快捷键。',
  'keymap.record.ime': '输入法正在组词，先结束输入再试。',
  'keymap.record.invalidKey': '这个物理键不能作为快捷键。',
  'keymap.record.conflict': '这个组合和平台命令冲突：{ids}（仍可保存）',
  'keymap.record.reserved': '这个组合是浏览器 / 系统保留键，保存后可能按不出来。',
  'keymap.save.failed': '保存失败：本地存储不可用，改动只在本次会话生效。',
  'keymap.resetAll.failed': '恢复失败：本地存储不可用。',
  'keymap.storage.corrupt': '本地存储里的键位数据读不出来，已按默认键显示；下次保存会覆盖它。',
  'keymap.group.platform': '应用快捷键',
  'keymap.platform.lede': '这些是开发工具注册的应用命令，键值直接来自平台快捷键目录；改完在编辑器外也生效。',
  'keymap.platform.recordHint': 'Esc 取消；Tab 到保存按钮。保存会带 revision 写回平台。',
  'keymap.platform.saving': '保存中…',
  'keymap.platform.reset': '恢复平台默认',
  'keymap.platform.reset.title': '删掉这条平台自定义，回到平台默认键',
  'keymap.platform.otherCommands': '其他应用命令',
  'keymap.platform.failed.stale': '平台快捷键已在别处改过，已重新读取；确认后再按一次保存。',
  'keymap.platform.failed.writeFailed': '写回平台失败，请重试。',
  'keymap.platform.failed.unreadable': '平台的快捷键配置读不出来，这次不能修改。',
  'keymap.platform.failed.notReady': '平台快捷键服务还没准备好，稍后再试。',
  'keymap.platform.failed.conflict': '平台拒绝保存：这个组合与 {ids} 冲突或不可用，请换一个组合。',
  'keymap.platform.failed.forbidden': '这不是开发工具注册的命令，不能在这一页修改。',
  'keymap.platform.failed.unavailable': '平台快捷键服务不可用，这次不能修改。',
  'symbol.notFound': '未找到符号：{name}',
  'symbol.javaServiceUnavailable': 'Java 语言服务不可用（没装 devtools-runs 或没起 jdtls）',
  'symbol.referencesNone': '没有找到引用',
  'symbol.implementationNone': '没有找到实现',
  'symbol.foundCount': '找到 {count} 处，已打开第一处',
  'symbol.candidates': '选择要跳转的符号',
  'symbol.outline': '大纲（Ctrl+F12）',
  'symbol.outlineEmpty': '这个文件还没有可列出的声明',
  'symbol.javaStarting': 'Java 语言服务还在启动 / 索引中（{status}），这次先用名字索引跳转 {name}',
  'symbol.javaUnavailable': 'Java 语言服务不可用：{reason}',
  'symbol.externalDocumentUnavailable': '语言服务给出了这个目标的源码位置，但编辑器打不开它（{uri}）。这类目标通常是语言服务自带的存根或工具链源码，本应作为只读页签打开。若宿主版本较旧，更新 devtools-runs 后重试。',
  'symbol.externalTargetNotAllowed': '目标在工作区外（{uri}），编辑器不会打开它。这是有意的边界：只有语言服务给出的目标才会以只读页签打开。',
  'symbol.declarationNone': '没有找到声明或定义',
  'symbol.declarationFallback': '语言服务未提供「转到声明」，已改用定义跳转',
  'symbol.navigationHistoryEmpty': '没有可返回的导航位置',
  'symbol.navigationForwardEmpty': '没有可前进的导航位置',
  // ── 票 06：多结果位置列表 / 声明处列用法 / 非 Java Ctrl+B ──────────
  'symbol.locations': '选择要跳转的位置',
  'symbol.locationsHint': '↑↓ 选择 · Enter 跳转 · Esc 取消',
  'symbol.usages': '用法',
  'symbol.usagesNone': '没有找到用法',
  'symbol.nonJavaDeclaration': '当前文件不是 Java 文档：Ctrl+B 不切换侧栏，也没有可跳转的声明',
  'symbol.implementationUnsupported': '语言服务不支持「转到实现」',
  // ── 票 07：转到类型声明（Ctrl+Shift+B） ────────────────────────
  'symbol.typeDeclarationNone': '没有找到类型声明',
  'symbol.typeDeclarationUnsupported': '语言服务不支持「转到类型声明」',
  'symbol.nonJavaTypeDeclaration': '当前文件不是 Java 文档：Ctrl+Shift+B 不切换侧栏，也没有可跳转的类型声明',

  // ── 预览 ──────────────────────────────────────────────────────
  'preview.loading': '载入中…',
  'preview.outsideWorkspace': '链接指向工作区外的文件，未打开：{p1}',
  'preview.binary': '二进制文件',
  'preview.image': '图片',
  'preview.media': '媒体',
  'preview.openExternal': '在新窗口打开',
  'preview.download': '下载',
  'preview.platform.open': '用平台预览打开',
  'preview.office.loading': '文档渲染中…（首次会启动转换器，稍慢）',
  'preview.office.unavailable': '这台机器上没有可用的 Office 转换服务，只能交给平台预览或下载。',
  'preview.office.missingFonts': '转换时缺 {count} 个字体，排版可能和原文有出入',
  'preview.office.invalid': '无法预览这个 Office 文件：可能已损坏、受密码保护，或与扩展名不符。',
  'preview.office.tooLarge': 'Office 文件（或转换后的 PDF）超过预览上限，请缩小文件后重试。',
  'preview.office.timeout': 'Office 转换超时，请重试。',
  'preview.office.busy': 'Office 预览任务排满了，稍后再试。',
  'preview.office.changed': '文件在转换期间被改动过，重新打开一次。',
  'preview.office.failed': 'Office 转换失败，没生成可用的 PDF。',
  'preview.sheet.loading': '表格解析中…',
  'preview.sheet.tooLarge': '表格超过预览上限（{size}），请下载后用 Excel 打开。',
  'preview.sheet.unsupported': '这个浏览器不支持在页面里解压 xlsx，无法预览表格。',
  'preview.sheet.invalid': '无法解析这个表格：可能已损坏、受密码保护，或不是真正的 .xlsx。',
  'preview.sheet.renderer': '表格渲染器没加载起来（宿主可能刚更新，需要重启一次）。可以先重试，或先用平台预览打开。',
  'preview.sheet.truncated': '表格太大，只画出了前一部分（超出上限的行列没有渲染）',
  'preview.paged': '分页预览',
  'preview.pages': '{count} 页',
  'preview.pageSize': '每页 {size}',
  'preview.loadMore': '载入更多',
  'preview.eof': '已到文件末尾',
  'preview.html.sandbox': 'HTML 在沙箱 iframe 里预览（拿不到会话凭据）',
  'preview.html.open': '在沙箱里打开',

  // ── Markdown ──────────────────────────────────────────────────
  'markdown.preview': '预览',
  'markdown.source': '源码',
  'markdown.toc': '大纲',
  'markdown.copy': '复制代码',
  'markdown.copied': '已复制',
  'markdown.footnotes': '脚注',
  /*
   * 代码块卡片工具栏的三条文案。
   *
   * ★ 逐字抄**平台自己的 zh-hans**（`dsh-client-locale` 的 `codeBlock.*`）。
   *   不抄的话 `MarkdownText` 拿不到 `toolbarLabels`，代码块会退回"裸 banner"
   *   样式（只有语言名 + 一个文字复制按钮、没有卡片外框、没有折行开关）——
   *   同一份 README 在对话区是卡片、在我们这里不是，一眼就看出来不是官方那套。
   */
  'markdown.codeBlock.title': '代码块',
  'markdown.codeBlock.wrap': '自动换行',
  'markdown.codeBlock.unwrap': '取消自动换行',

  // ── JSONL ─────────────────────────────────────────────────────
  'jsonl.empty': '这个文件是空的',
  'jsonl.capped': '记录太多，只渲染了前 500 条 —— 切到源码模式看全部',

  // ── Mermaid ──────────────────────────────────────────────────
  'mermaid.loading': '正在加载绘图引擎…',
  'mermaid.failed': '这张图画不出来：',

  // ── 对话框 ────────────────────────────────────────────────────
  'dialog.newFile.title': '新建文件',
  'dialog.newFile.placeholder': '相对当前目录的路径，例如 src/app.ts',
  'dialog.newFolder.title': '新建文件夹',
  'dialog.newFolder.placeholder': '文件夹名',
  'dialog.rename.title': '重命名',
  'dialog.rename.placeholder': '新名字',
  'dialog.confirm': '确定',
  'dialog.cancel': '取消',
  'dialog.delete.title': '删除 {count} 个条目',
  'dialog.delete.body': '这个操作不可撤销。目录会被整棵删除。',
  'dialog.delete.confirm': '删除',

  // ── 搜索 ──────────────────────────────────────────────────────
  'search.reveal': '在文件树中显示',

  // ── 传输与提示 ────────────────────────────────────────────────
  'transfer.upload.title': '上传 {count} 个文件',
  'transfer.upload.titleOne': '上传 {name}',
  'transfer.upload.done': '已上传 {count} 个文件',
  'transfer.upload.failed': '{count} 个文件上传失败：{reason}',
  'transfer.upload.tooLarge': '超过单次上传上限（{size}）',
  'transfer.download.title': '下载 {name}',
  'transfer.download.failed': '下载失败：{reason}',
  'transfer.download.large': '{name} 较大（{size}），已交给浏览器下载',
  'notice.deleted': '已删除 {count} 项',
  'notice.deletePartial': '已删除 {count} 项；{name} 未能删除：{reason}',

  // ── 设置 ──────────────────────────────────────────────────────
  // ★ 设置 →「开发工具」里的页签文字（短名，四条页签并排）。
  // ★ 这一页挂在页签条下面，**不再**画自己的大标题（会和页签文字重复），所以没有
  //   `settings.title` 这类文案 —— 只有一句 lede 说明值和来源。
  'tab.settings': '文件',
  'settings.previewMode': '默认打开方式',
  'settings.previewMode.auto': '自动（文本进编辑器，媒体进预览）',
  'settings.previewMode.editor': '总是先试编辑器',
  'settings.previewMode.preview': '总是先试预览',
  'settings.wordWrap': '编辑器默认折行',
  'settings.wordWrap.note': '打开文本文件时编辑器默认软换行',
  'editorPrefs.section': '编辑器偏好',
  'editorPrefs.section.description': '每个用户在本机生效的编辑器行为。',
  'editorPrefs.previewMode.hint': '新建或重新打开文件时使用；已打开的文件可在标题栏切换。',
  'settings.htmlPreview': '允许 HTML 沙箱预览',
  'settings.htmlPreview.note': '关掉后文件面板里不出现「在沙箱里打开」的入口',
  'settings.maxEditableBytes': '编辑器体积上限（字节）',
  'settings.pageBytes': '分页预览每页字节数',
  'settings.lede': '文件组件的部署配置：体积上限、分页大小与 HTML 沙箱预览。值来自宿主加载本组件时的 patch 行（config: 段），不是在这一页改的；折行与默认打开方式在「编辑器偏好」里调整。',
  'settings.effectiveConfiguration': '生效配置',
  'settings.readOnly': '只读',
  'settings.yes': '是',
  'settings.no': '否',
  'settings.hint': '这些值由宿主配置决定，改完需要重启对应的插件行。',

  // ── IDE 配置：编辑器域（文件 / 键盘映射两个节共用） ──────────
  // 域 label / description 是声明里的 locale 键（8 套字典齐）；域名与节名不同，
  // 所以左侧导航显示「编辑器」、域里是「文件」「键盘映射」两节。
  'domain.editor': '编辑器',
  'domain.editor.description': '文件与键盘映射的编辑器设置。',

  // ── 工作台 ────────────────────────────────────────────────────

  // ── 通用 ──────────────────────────────────────────────────────
  'preview.imageFailed': '图片加载失败',
  'common.retry': '重试',
  'common.copied': '已复制',
  'common.close': '关闭',

  // ── 文件树：标题栏的三个动作 + 在文件夹显示 ───────────────────
  'tree.expandAll': '全部展开',
  'tree.expandAll.limit': '内容太多：已展开 {count} 个目录后停下，剩下的请点开单个目录',
  'tree.locateOpened': '定位到已打开的文件',
  'tree.locateOpened.none': '编辑器里还没有打开的文件',
  'tree.revealInFolder.noRoot': '工作区根还没解析出来，无法在文件夹中显示',
  'tree.revealInFolder.failed': '系统没有接受这次定位请求',
  'tree.revealInFolder': '在文件夹显示',

  // ── 快速打开 / 在文件中查找（IDEA 的 Shift+Ctrl+N / Ctrl+Shift+F） ──

  // ── 搜索窗（票 03：All / Files 第一条竖切） ───────────────────
  'search.tab.all': '全部',
  'search.tab.classes': '类',
  'search.tab.files': '文件',
  'search.shortcuts': '↑↓ 选择 · Enter 打开 · Esc 关闭 · Tab 切换页签',
  'search.tab.text': '文本',
  'search.placeholder.all': '输入文件名或要查找的内容…',
  'search.placeholder.classes': '输入类名…',
  'search.placeholder.files': '输入文件名…',
  'search.placeholder.text': '输入要在文件中查找的内容…',
  'search.status.count': '{count} 个结果',
  'search.status.loading': '正在搜索…',
  'search.status.noSession': '当前没有会话',
  'search.status.buildingIndex': '正在建立索引…（先显示已扫到的结果）',
  'search.status.noRoot': '工作区根还没解析出来',
  'search.status.error': '有一个数据源没有响应，其余结果照常',
  'search.status.declarationLoading': '正在建立声明索引…（先显示文件名结果）',
  'search.status.declarationTruncated': '声明索引只覆盖了前 {count} 条',
  'search.status.declarationQuota': '声明索引只覆盖了前 {count} 条，其中 {languages}',
  'search.status.declarationQuotaEntry': '{language} {count} 条',
  'search.status.declarationUnavailable': '当前宿主不支持声明索引（只搜索文件名）',
  // 占位行：索引还在建的时候，结果区不是一片空白，而是这一行进度。
  'search.building.declarationTitle': '正在建立声明索引',
  'search.building.declarationProgress': '已扫描 {count} 个文件',
  'search.text.truncated': '只显示了一部分（命中太多）',
  'search.text.incomplete': '到时限了，结果可能不完整',
  'search.empty.none': '没有匹配的结果',
  'search.action.more': '查看更多 {count} 条',
  'search.command.gotoFile': '转到文件',
  'search.command.open': '全局搜索',
  'search.open.jdtUnavailable': '这个类目标无法打开：缺少可识别的工作区路径或类源码 URI',
  'search.status.languageIndexing': '语言服务正在索引，结果可能不全',

  // ── 编辑器 gutter 的启动菜单（票 02；固定三项：运行 / 调试 / 打开运行配置） ──
  "run.menu.run": "运行",
  "run.menu.debug": "调试",
  "run.menu.hint": "↑↓ 选择 · Enter 运行 · Esc 关闭",
  "run.menu.aria": "这个入口的运行 / 调试操作",
  // 不可用的动作整项不出现（spec D5：不画灰按钮），所以没有「禁用原因」文案；
  // 下面两条对应「打开运行配置」这一项。
  "run.menu.openConfig": "打开运行配置",
  "run.menu.openConfigUnsupported": "当前运行组件还不支持打开运行配置（升级后重试）",
  // 票 01（run-failure-and-diagnostics）：启动失败已在目标工具窗打开完整信息，
  // 编辑器只弹一句短提示（spec §5 T1）。
  // ── jar / JDK 类源码页签（票 13） ─────────────────────────────
  'classfile.readonly': '只读',
  'classfile.loading': '正在读取类源码…',
  'classfile.oldHost': '当前宿主版本还不支持读取 jar / JDK 源码（缺少 javaClassFile 端点）。更新 devtools-runs 后重试。',
  'classfile.noApi': 'Java 语言服务不可用（没装 devtools-runs 或没起 jdtls）。',
  'classfile.outline': '类结构',
  'classfile.refresh': '重新读取',
  'classfile.download': '下载源码',
  'classfile.downloadUnavailable': '没有可用的 Maven 下载入口（没装 dsh-ide-lang-java 或 Maven 页未加载）',
  'classfile.downloadStarted': '已开始下载源码（进度在运行实例里），完成后会自动刷新',
  'classfile.downloadFailed': '启动下载失败：{reason}',
  'classfile.noSource': '没有取到源码：{reason}',
  'classfile.noSourceGeneric': '没有取到源码（这个类没有附带的源码包）',
  'classfile.noReason': '语言服务没有说明原因；可以先下载源码再重新读取。',
  'classfile.timeout': '下载后仍未读到源码；等 Maven 跑完再点「重新读取」',
  // ── 外部只读文档的来源副标题（票 05） ─────────────────────────
  'document.origin.server': '语言服务给出',
  'document.origin.toolchain': '工具链自带',
  'document.origin.dependency': '项目依赖',
  // ── 重命名符号（Shift+F6） ──────────────────────────────────
  'keymap.editor.renameSymbol': '重命名符号',
  'keymap.editor.refactor': '重构…',
  'editor.callHierarchy': '调用层次',
  'editor.typeHierarchy': '类型层次',
  'hierarchy.title.call': '调用层次',
  'hierarchy.title.type': '类型层次',
  'hierarchy.close': '关闭',
  'hierarchy.incoming': '调用方',
  'hierarchy.outgoing': '被调用',
  'hierarchy.supertypes': '父类型',
  'hierarchy.subtypes': '子类型',
  'hierarchy.loading': '加载中…',
  'hierarchy.empty': '没有相关条目',
  'hierarchy.error': '层次请求失败：{reason}',
  'hierarchy.none': '光标处没有可用的层次符号',
  'hierarchy.unavailable': '当前文件没有可用的语言服务（或工作区根未知）',
  'hierarchy.expand': '展开',
  'hierarchy.collapse': '折叠',
  'editor.safeDelete': '安全删除…',
  'safeDelete.noSymbol': '光标处没有可安全删除的符号',
  'safeDelete.unsupportedKind': '暂不支持安全删除此符号类型：{kind}',
  'safeDelete.cannotVerify': '无法核对引用，未删除：{reason}',
  'safeDelete.hasUsages': '符号“{name}”仍有 {count} 处引用，未删除',
  'safeDelete.deleted': '已安全删除“{name}”',
  'safeDelete.changed': '文档在核对期间发生变化，未删除',
  'safeDelete.applyFailed': '删除失败：{reason}',
  'safeDelete.unavailable': '当前文件没有可用的语言服务（或工作区根未知）',
  'symbol.renamePrompt': '新名称',
  'symbol.renameConfirm': '重命名',
  'symbol.renameCancel': '取消',
  'symbol.renameWorking': '重命名中…',
  'symbol.renameEmpty': '请输入新的符号名',
  'symbol.renameNoSymbol': '光标处没有可重命名的符号',
  'symbol.renameUnsupported': '当前语言服务不支持重命名符号',
  'symbol.renameUnavailable': '语言服务不可用：{p1}',
  'symbol.renameFailed': '重命名失败',
  'symbol.renameNoChanges': '没有可应用的重命名修改',
  'symbol.renameApplied': '已重命名（{p1} 个文件，{p2} 处修改）',
  // ── 本地历史（Local History） ────────────────────────────────
  'editor.localHistory': '本地历史…',
  'history.title': '本地历史',
  'history.loading': '正在读取本地历史…',
  'history.empty': '这个文件还没有本地历史版本。',
  'history.empty.hint': '保存修改后，旧版本会保留在这里。',
  'history.listLabel': '历史版本列表',
  'history.entry.summary': '{size} · {hash}',
  'history.entry.reason.save': '保存前备份',
  'history.entry.reason.restore': '恢复前备份',
  'history.detail.placeholder': '从左侧选择一个历史版本。',
  'history.detail.loading': '正在读取快照…',
  'history.tab.diff': '与当前比较',
  'history.tab.content': '快照内容',
  'history.diff.label': '历史版本与当前编辑器内容的差异',
  'history.diff.summary': '当前内容相比历史版本：+{added} 行新增，-{removed} 行删除',
  'history.diff.empty': '与当前内容相同，没有差异。',
  'history.diff.truncated': '差异过多，只显示前 {shown} 行（共 {total} 行）。',
  'history.content.label': '历史快照（只读）',
  'history.content.empty': '（空文件）',
  'history.restore': '恢复此版本',
  'history.restore.confirmTitle': '确认恢复此历史版本？',
  'history.restore.confirmBody':
    '当前文件会被这个历史版本覆盖；覆盖前会先把当前磁盘内容存入本地历史。编辑器中未保存的改动会丢失。',
  'history.restore.confirm': '确认恢复',
  'history.restore.cancel': '取消',
  'history.restore.restoring': '正在恢复…',
  'history.restore.done': '已恢复该历史版本，当前内容已存入本地历史。',
  'history.error.expired': '该历史版本已过期或已被清理，无法读取。',
  'history.error.corrupt': '该历史快照已损坏或缺少内容文件，无法读取或恢复。',
  'history.error.unavailable': '本地历史服务不可用（宿主未加载或版本过旧）。',
  'history.error.load': '读取本地历史失败：{reason}',
  'history.error.restore': '恢复历史版本失败：{reason}',
  // 编辑器测试 gutter（行号旁的测试运行按钮）。
  'test.run': '运行测试',
  'test.running': '正在运行测试',
  'test.cancelling': '正在取消测试',
  'test.passed': '测试通过',
  'test.failed': '测试失败',
  'test.skipped': '测试已跳过',
  'test.cancelled': '测试已取消',
  'test.cancel': '取消运行',
  'test.saveFailed': '保存失败，未运行测试',
  'test.unavailable': '当前测试无法运行，请保存文件后重试',

  // ── Agent 协作（G1：右键在 IDE 打开 / Follow Agent） ────────────
  'openInIde.menu': '在 IDE 编辑器中打开',
  'openInIde.outsideWorkspace': '无法在 IDE 编辑器中打开：文件不在当前工作区内（{path}）',
  'openInIde.noRoot': '无法在 IDE 编辑器中打开：工作区根目录尚未解析出来',
  'openInIde.failed': '在 IDE 编辑器中打开失败',
  'openInIde.dirty': '已在 IDE 编辑器中打开（有未保存的改动，未从磁盘重新载入）：{path}',
  'follow.toggle.label': '跟随',
  'follow.toggle.on': '跟随 Agent：已开启，点击关闭',
  'follow.toggle.off': '跟随 Agent：已关闭，点击开启',
  'follow.dirtyNotice': 'Agent 修改了 {path}，该文件有未保存的改动，未自动重新载入。',
  'follow.unavailable': '会话服务尚未就绪，暂时无法跟随 Agent',

  // ── Inline Assistant（选区 AI 改写） ────────────────────────────
  'keymap.editor.inlineAssist': 'AI 改写选中内容',
  'inlineAssist.toolbar': 'AI 改写选中内容',
  'inlineAssist.unavailable': 'Inline Assistant 不可用（没有可用的模型服务，或已在配置中关闭）',
  'inlineAssist.title': 'Inline Assistant',
  'inlineAssist.close': '关闭',
  'inlineAssist.promptLabel': '告诉 AI 如何改写选中的代码',
  'inlineAssist.promptPlaceholder': '例如：提取为一个函数，或改写为 async/await',
  'inlineAssist.promptHint': '只会替换选中的内容（未选中时使用当前行），应用前可预览差异；取消不会写入文件。',
  'inlineAssist.generate': '生成',
  'inlineAssist.regenerate': '重新生成',
  'inlineAssist.generating': '正在生成…',
  'inlineAssist.cancel': '取消',
  'inlineAssist.apply': '应用',
  'inlineAssist.applying': '正在应用…',
  'inlineAssist.applied': '已应用 Inline Assistant 改写',
  'inlineAssist.previewTitle': '预览改动',
  'inlineAssist.previewSummary': '将替换选区：+{added} 行，-{removed} 行',
  'inlineAssist.previewEmpty': '没有改动',
  'inlineAssist.previewTruncated': '差异过长，仅显示前 {shown} 行（共 {total} 行）',
  'inlineAssist.diffLabel': '选区改动预览',
  'inlineAssist.error.noModel': '当前宿主没有可用的模型服务，无法使用 Inline Assistant。',
  'inlineAssist.error.disabled': 'Inline Assistant 已在 IDE 配置中关闭。',
  'inlineAssist.error.noRoute': '没有可用的模型路由。请在会话中选择模型，或配置 Inline Assistant 的模型。',
  'inlineAssist.error.emptyOutput': '模型没有返回可用的改写内容。',
  'inlineAssist.error.tooLarge': '选中的内容过大，无法一次改写。请缩小选区后重试。',
  'inlineAssist.error.canceled': '已取消生成。',
  'inlineAssist.error.timeout': '生成超时，请重试。',
  'inlineAssist.error.providerError': '模型调用失败：{detail}',
  'inlineAssist.error.truncatedOutput': '模型输出达到上限，结果不完整，未应用。请缩小选区或简化指令后重试。',
  'inlineAssist.error.invalidInput': '请求无效：请检查指令与选区。',
  'inlineAssist.error.transport': '请求 Inline Assistant 失败：{detail}',
  'inlineAssist.error.stale': '文档在生成期间发生了变化，已拒绝应用。请重新生成。',
  'inlineAssist.error.externalChange': '磁盘上的文件已被外部修改，已拒绝应用。请重新载入或重新生成。',
  'inlineAssist.error.conflict': '文件在多个分栏中打开且内容不一致，已拒绝应用。请先保存或关闭其中一个分栏。',
  'inlineAssist.error.noSave': '改写已应用到编辑器，但找不到保存入口，请手动保存。',
  'inlineAssist.error.saveFailed': '改写已应用到编辑器，但保存失败：{detail}。请手动保存或检查错误提示。',
  'inlineAssist.error.noSelection': '请先在编辑器中选择要改写的代码，或把光标放在非空行上。',
  'inlineAssist.error.readOnly': '只读编辑器不支持 Inline Assistant。',
  'inlineAssist.error.noIdentity': '当前编辑器没有关联工作区文件，无法使用 Inline Assistant。',
  'inlineAssist.error.closed': '编辑器已关闭，已取消 Inline Assistant。',
  'inlineAssist.error.noChange': '模型返回的内容与原选区相同，没有可应用的改动。',
  'inlineAssist.error.unknown': 'Inline Assistant 失败。',
} as const

/** 字典的键位联合。`LocaleNamespaceMap` 收的就是它。 */
export type FilesLocaleKey = keyof typeof zh

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    /** 开发工具 · 文件的界面文案。 */
    'devtools-files': FilesLocaleKey
  }
}

/** 全部英文文案；缺一条键就编译不过。 */
export const en: Record<FilesLocaleKey, string> = {
  'tab.files': 'Files',
  'tab.problems': 'Problems',
  'problems.count': '{errors} errors, {warnings} warnings',
  'problems.noService': 'The language service is unavailable (not installed or not started)',
  'problems.empty': 'No problems',
  'problems.loading': 'Loading diagnostics…',
  'problems.sources.filter': 'Filter by source',
  'problems.sources.all': 'All',
  'problems.sources.unattributed': 'Unattributed',
  'problems.sources.empty': 'No problems from the selected sources',

  'tree.loading': 'Loading…',
  'tree.empty': 'This folder is empty',
  'tree.error': 'Could not read this folder',
  'tree.truncated': 'Too many entries; showing a subset',
  'tree.drop.root': 'Drop to upload into the workspace root',
  'tree.drop.target': 'Drop to upload into {path}',
  'tree.newFile': 'New file',
  'tree.newFolder': 'New folder',
  'tree.rename': 'Rename',
  'tree.delete': 'Delete',
  'tree.refresh': 'Refresh',
  'tree.collapseAll': 'Collapse all',
  'tree.copyPath': 'Copy path',
  'tree.copyRelativePath': 'Copy relative path',
  'openwith.title': 'Open in editor',
  'tree.download': 'Download',
  'tree.openPreview': 'Click to preview · double-click to pin',
  'tree.hint.blankSession':
    'The conversation area is not visible right now (blank session, or the fullscreen right sidebar covers it), so conversation file tabs cannot open. Files still open in the preview below.',

  'view.files': 'Editor',
  'tab.close': 'Close',
  'tab.closeOthers': 'Close others',
  'tab.closeRight': 'Close to the Right',
  'tab.closeAll': 'Close all',
  'tab.split': 'Split Right',
  'tab.splitClose': 'Close Split',
  'tab.add': 'New split / open in the other pane',
  'tab.openInRight': 'Open in the right pane',
  'tab.dropSplit': 'Drop here to split',
  'tab.dropMove': 'Drop here to move to this pane',
  'tab.copyPath': 'Copy Path',
  'tab.copyRelPath': 'Copy Relative Path',
  'tab.reload': 'Reload',

  'editor.save': 'Save',
  'editor.saving': 'Saving…',
  'editor.saved': 'Saved',
  'editor.unsaved': 'Unsaved',
  'editor.wrap': 'Wrap',
  'editor.noWrap': 'No wrap',
  'editor.discard': 'Discard changes',
  'editor.reload': 'Reload from disk',
  'editor.dirty.title': 'Unsaved changes',
  'editor.dirty.body': 'Closing this tab discards unsaved changes.',
  'editor.dirty.save': 'Save and close',
  'editor.dirty.saving': 'Saving…',
  'editor.dirty.confirm': 'Discard and close',
  'editor.dirty.cancel': 'Keep editing',
  'editor.move.sameLine': 'The same line contains multiple members; moving is not supported yet',
  'editor.move.rollback': 'Moving would break Java syntax; cancelled',

  // ── Find / replace inside the editor (Mod-F) ──────────────────
  'editor.find.label': 'Find in file',
  'editor.find.placeholder': 'Find',
  'editor.find.replacePlaceholder': 'Replace',
  'editor.find.next': 'Next match',
  'editor.find.previous': 'Previous match',
  'editor.find.close': 'Close find',
  'editor.find.toggleReplace': 'Show replace',
  'editor.find.matchCase': 'Match case',
  'editor.find.wholeWord': 'Match whole word',
  'editor.find.selectAll': 'Select all matches',
  'editor.find.regexp': 'Use regular expression',
  'editor.find.replace': 'Replace',
  'editor.find.replaceAll': 'Replace all',
  'editor.find.noResults': 'No results',
  'editor.find.invalidRegexp': 'Invalid regexp',
  'editor.find.position': '{index} of {total}',
  'editor.find.matches': '{total} matches',
  // Phrases for CodeMirror's built-in commands: the keys are English literals, the values are UI text.
  'editor.find.phrase.gotoLine': 'Go to line',
  'editor.find.phrase.go': 'Go',
  'editor.find.phrase.replacedMatches': 'Replaced $ matches',
  'editor.find.phrase.replacedMatchOnLine': 'Replaced match on line $',
  'editor.find.phrase.currentMatch': 'Current match',
  'editor.find.phrase.onLine': 'on line',
  // ── Keyboard map (ticket 01: action names in the command table) ──
  'keymap.editor.duplicateLine': 'Duplicate Line or Selection',
  'keymap.editor.deleteLine': 'Delete Line',
  'keymap.editor.startNewLine': 'Start New Line',
  // Command action names migrated in ticket 02 (used by the settings page/help).
  'keymap.editor.moveMemberUp': 'Move Member Up',
  'keymap.editor.moveMemberDown': 'Move Member Down',
  'keymap.editor.gotoSymbol': 'Go to Class',
  'keymap.editor.gotoDeclaration': 'Go to Declaration',
  // Ticket 07: Go to Type Declaration (Ctrl+Shift+B).
  'keymap.editor.gotoTypeDeclaration': 'Go to Type Declaration',
  'keymap.editor.gotoImplementation': 'Go to Implementation',
  'keymap.editor.gotoReferences': 'Find References',
  'keymap.editor.fileStructure': 'File Structure',
  'keymap.editor.navBack': 'Navigate Back',
  'keymap.editor.navBackAlias': 'Back (alias)',
  'keymap.editor.navForward': 'Navigate Forward',
  'keymap.editor.navForwardAlias': 'Forward (alias)',
  // Ticket 05: F2 / Shift+F2 diagnostic navigation.
  'keymap.editor.nextProblem': 'Next Problem',
  'keymap.editor.previousProblem': 'Previous Problem',
  // ── Keymap settings page (ticket 03: read-only list / search / status badges) ──
  'keymap.tab': 'Keymap',
  'keymap.lede': 'Every editor command with the key it currently uses, where the key comes from, and whether it can be pressed here. Use "Change key" to record a new combination, block the key, or restore the default; changes take effect immediately and are stored locally.',
  'keymap.group.editing': 'Editing',
  'keymap.group.navigation': 'Navigation',
  'keymap.group.search': 'Search',
  'keymap.group.run': 'Run',
  'keymap.group.workbench': 'Workbench',
  'keymap.source.default': 'Default',
  'keymap.source.override': 'Custom',
  'keymap.source.blocked': 'Blocked',
  'keymap.source.platform': 'Platform',
  'keymap.source.unbound': 'Unset',
  'keymap.source.builtin': 'Editor built-in',
  'keymap.unbound': 'Unbound',
  'keymap.status.normal': 'OK',
  'keymap.status.conflict': 'Conflicts with platform command',
  'keymap.status.conflict.title': 'A platform shortcut already uses this combination: {ids}',
  'keymap.status.reserved': 'Reserved by browser',
  'keymap.status.reserved.title': 'The browser or OS already reserves this combination, so the page may never receive it',
  'keymap.status.platform': 'Handled by platform outside the editor',
  'keymap.status.platform.title': 'This command runs in the platform shortcut service and also works outside the editor',
  'keymap.search.label': 'Search commands',
  'keymap.search.placeholder': 'Action name, alias, or key combination, e.g. "Duplicate Line" or Ctrl+D',
  'keymap.search.hint': 'Filter by action name, Chinese or English alias, or the current key combination. Press Esc to clear.',
  'keymap.search.clear': 'Clear search',
  'keymap.search.noMatch.title': 'No matching commands',
  'keymap.search.noMatch.hint': 'Try an action name, a Chinese or English alias, or a key combination, e.g. "Duplicate Line" or "Ctrl+D".',
  'keymap.search.noMatch.clear': 'Clear search and show all commands',
  'keymap.count': '{count} commands',
  'keymap.filteredCount': 'Matching commands: {count}',
  'keymap.empty': 'The command table is still empty in this version (commands appear after an upgrade).',
  'keymap.storage.unavailable': 'Browser local storage is unavailable: default keys are shown and custom overrides may be missing.',
  'keymap.platform.unavailable': 'The platform shortcut service is unavailable, so conflicts and browser-reserved keys cannot be checked right now.',
  'keymap.keyboardHint': 'Use Up / Down inside the list and Home / End for the first and last row; Tab moves between the search box and the list.',
  'keymap.hint': 'Keys come from the command table and the IDEA template; after an edit the next keypress in the editor uses the new binding. Conflicts and browser-reserved keys are only warnings — they never block saving.',
  'keymap.action.edit': 'Change key',
  'keymap.action.edit.title': 'Press the combination you want to use instead',
  'keymap.action.clear': 'Clear (block)',
  'keymap.action.clear.title': 'Blocking swallows this combination without running anything',
  'keymap.action.reset': 'Restore default',
  'keymap.action.reset.title': 'Remove this override and go back to the IDEA template',
  'keymap.action.resetAll': 'Restore all defaults ({count})',
  'keymap.action.resetAll.title': 'Clear every override and block, back to the IDEA template',
  'keymap.record.surface': 'Press the new key combination',
  'keymap.record.waiting': 'Waiting for keys…',
  'keymap.record.current': 'Captured: {keycap}',
  'keymap.record.hint': 'Esc cancels; Tab moves to the Save / Cancel buttons.',
  'keymap.record.save': 'Save',
  'keymap.record.cancel': 'Cancel',
  'keymap.record.modifierOnly': 'Modifiers alone are not enough — press a regular key too.',
  'keymap.record.altGraph': 'AltGraph is an input-method combination, not a shortcut.',
  'keymap.record.ime': 'The input method is composing; finish the input and try again.',
  'keymap.record.invalidKey': 'This physical key cannot be used as a shortcut.',
  'keymap.record.conflict': 'This combination conflicts with a platform command: {ids} (you can still save)',
  'keymap.record.reserved': 'This combination is reserved by the browser / OS; it may never reach the page after saving.',
  'keymap.save.failed': 'Save failed: local storage is unavailable, so the change only applies to this session.',
  'keymap.resetAll.failed': 'Restore failed: local storage is unavailable.',
  'keymap.storage.corrupt': 'Stored keymap data could not be read, so default keys are shown; the next save overwrites it.',
  'keymap.group.platform': 'Application shortcuts',
  'keymap.platform.lede': 'Commands that the devtools suite registers with the platform. Their keys come straight from the platform shortcut catalog; changes also apply outside the editor.',
  'keymap.platform.recordHint': 'Esc cancels; Tab moves to Save. Saving writes back to the platform with the current revision.',
  'keymap.platform.saving': 'Saving…',
  'keymap.platform.reset': 'Restore platform default',
  'keymap.platform.reset.title': 'Remove this platform override and go back to the platform default',
  'keymap.platform.otherCommands': 'other application commands',
  'keymap.platform.failed.stale': 'The platform shortcut was changed elsewhere; the catalog has been reloaded — review it and press Save again.',
  'keymap.platform.failed.writeFailed': 'Writing back to the platform failed; please retry.',
  'keymap.platform.failed.unreadable': 'The platform shortcut configuration cannot be read, so it cannot be changed right now.',
  'keymap.platform.failed.notReady': 'The platform shortcut service is not ready yet; try again later.',
  'keymap.platform.failed.conflict': 'The platform rejected the save: this combination conflicts with or is unavailable because of {ids}. Pick another combination.',
  'keymap.platform.failed.forbidden': 'This command is not registered by the devtools suite, so it cannot be edited here.',
  'keymap.platform.failed.unavailable': 'The platform shortcut service is unavailable, so it cannot be changed right now.',
  'symbol.notFound': 'Symbol not found: {name}',
  'symbol.javaServiceUnavailable': 'The Java language service is unavailable (devtools-runs is not installed or jdtls is stopped)',
  'symbol.referencesNone': 'No references found',
  'symbol.implementationNone': 'No implementation found',
  'symbol.foundCount': '{count} result(s); the first one was opened',
  'symbol.candidates': 'Choose a symbol to jump to',
  'symbol.outline': 'Outline (Ctrl+F12)',
  'symbol.outlineEmpty': 'This file has no declarations to list yet',
  'symbol.javaStarting': 'The Java language service is still starting/indexing ({status}); falling back to the name index for {name}',
  'symbol.javaUnavailable': 'The Java language service is unavailable: {reason}',
  'symbol.externalDocumentUnavailable': 'The language service resolved this target, but the editor cannot open its source ({uri}). Targets like this are usually stubs or toolchain sources bundled with the language service and should open in a read-only tab. If the host is older, update devtools-runs and try again.',
  'symbol.externalTargetNotAllowed': 'The target is outside the workspace ({uri}), so the editor will not open it. This is intentional: only targets returned by a language service open as read-only tabs.',
  'symbol.declarationNone': 'No declaration or definition found',
  'symbol.declarationFallback': 'The language service has no "Go to Declaration"; jumped to the definition instead',
  'symbol.navigationHistoryEmpty': 'No navigation history to go back to',
  'symbol.navigationForwardEmpty': 'No forward navigation history',
  // ── Ticket 06: multi-result location list / declaration usages / non-Java Ctrl+B ──
  'symbol.locations': 'Choose a location to jump to',
  'symbol.locationsHint': '↑↓ select · Enter jump · Esc cancel',
  'symbol.usages': 'Usages',
  'symbol.usagesNone': 'No usages found',
  'symbol.nonJavaDeclaration': 'This file is not a Java document: Ctrl+B no longer toggles the sidebar, and there is no declaration to jump to',
  'symbol.implementationUnsupported': 'The language service does not support "Go to Implementation"',
  // ── Ticket 07: Go to Type Declaration (Ctrl+Shift+B) ──
  'symbol.typeDeclarationNone': 'No type declaration found',
  'symbol.typeDeclarationUnsupported': 'The language service does not support "Go to Type Declaration"',
  'symbol.nonJavaTypeDeclaration': 'This file is not a Java document: Ctrl+Shift+B no longer toggles the sidebar, and there is no type declaration to jump to',

  'preview.loading': 'Loading…',
  'preview.outsideWorkspace': 'The link points outside the workspace, so it was not opened: {p1}',
  'preview.binary': 'Binary file',
  'preview.image': 'Image',
  'preview.media': 'Media',
  'preview.openExternal': 'Open in a new window',
  'preview.download': 'Download',
  'preview.platform.open': 'Open in platform preview',
  'preview.office.loading': 'Rendering document… (the first conversion starts the engine, so it can take a while)',
  'preview.office.unavailable':
    'No Office conversion service is available on this host; use the platform preview or download instead.',
  'preview.office.missingFonts': 'Conversion is missing {count} font(s); the layout may differ from the original',
  'preview.office.invalid': 'Cannot preview this Office file: it may be corrupt, password-protected, or not match its extension.',
  'preview.office.tooLarge': 'The Office file (or the converted PDF) is over the preview limit. Try a smaller file.',
  'preview.office.timeout': 'Office conversion timed out. Try again.',
  'preview.office.busy': 'Office previews are busy right now. Try again shortly.',
  'preview.office.changed': 'The file changed while it was being converted. Reopen the tab.',
  'preview.office.failed': 'Office conversion failed and produced no usable PDF.',
  'preview.sheet.loading': 'Parsing spreadsheet…',
  'preview.sheet.tooLarge': 'The spreadsheet is over the preview limit ({size}). Download it and open it in Excel.',
  'preview.sheet.unsupported': 'This browser cannot inflate xlsx in the page, so the spreadsheet cannot be previewed.',
  'preview.sheet.invalid': 'Cannot parse this spreadsheet: it may be corrupt, password-protected, or not a real .xlsx.',
  'preview.sheet.renderer':
    'The spreadsheet renderer did not load (the host may have just been updated and needs a restart). Retry, or use the platform preview for now.',
  'preview.sheet.truncated': 'The sheet is too large; only the first part is rendered',
  'preview.paged': 'Paged preview',
  'preview.pages': '{count} pages',
  'preview.pageSize': '{size} per page',
  'preview.loadMore': 'Load more',
  'preview.eof': 'End of file',
  'preview.html.sandbox': 'HTML previews in a sandboxed iframe (no session credentials)',
  'preview.html.open': 'Open in the sandbox',

  'markdown.preview': 'Preview',
  'markdown.source': 'Source',
  'markdown.toc': 'Outline',
  'markdown.copy': 'Copy code',
  'markdown.copied': 'Copied',
  'markdown.footnotes': 'Footnotes',
  /* 逐字抄平台 en（`dsh-client-locale` 的 `codeBlock.*`）—— 理由见 zh 那一段。 */
  'markdown.codeBlock.title': 'Code block',
  'markdown.codeBlock.wrap': 'Wrap lines',
  'markdown.codeBlock.unwrap': 'Do not wrap lines',

  'jsonl.empty': 'This file is empty',
  'jsonl.capped': 'Too many records — only the first 500 are rendered. Switch to source to see all.',

  // ── Mermaid ──────────────────────────────────────────────────
  'mermaid.loading': 'Loading the diagram engine…',
  'mermaid.failed': 'This diagram could not be rendered:',

  'dialog.newFile.title': 'New file',
  'dialog.newFile.placeholder': 'Path relative to this folder, e.g. src/app.ts',
  'dialog.newFolder.title': 'New folder',
  'dialog.newFolder.placeholder': 'Folder name',
  'dialog.rename.title': 'Rename',
  'dialog.rename.placeholder': 'New name',
  'dialog.confirm': 'OK',
  'dialog.cancel': 'Cancel',
  'dialog.delete.title': 'Delete {count} items',
  'dialog.delete.body': 'This cannot be undone. Folders are removed recursively.',
  'dialog.delete.confirm': 'Delete',

  'search.reveal': 'Reveal in file tree',

  'transfer.upload.title': 'Uploading {count} files',
  'transfer.upload.titleOne': 'Uploading {name}',
  'transfer.upload.done': 'Uploaded {count} files',
  'transfer.upload.failed': '{count} files failed to upload: {reason}',
  'transfer.upload.tooLarge': 'Exceeds the per-upload limit ({size})',
  'transfer.download.title': 'Downloading {name}',
  'transfer.download.failed': 'Download failed: {reason}',
  'transfer.download.large': '{name} is large ({size}); handed to the browser download',
  'notice.deleted': 'Deleted {count} items',
  'notice.deletePartial': 'Deleted {count} items; could not delete {name}: {reason}',

  'tab.settings': 'Files',
  'settings.previewMode': 'Default open mode',
  'settings.previewMode.auto': 'Automatic (text in the editor, media in preview)',
  'settings.previewMode.editor': 'Always try the editor first',
  'settings.previewMode.preview': 'Always try preview first',
  'settings.wordWrap': 'Wrap editor lines by default',
  'settings.wordWrap.note': 'Text files open with soft wrap on by default',
  'editorPrefs.section': 'Editor preferences',
  'editorPrefs.section.description': 'Per-user editor behavior on this computer.',
  'editorPrefs.previewMode.hint': 'Used for newly opened or reopened files; switch an open file from its title bar.',
  'settings.htmlPreview': 'Allow sandboxed HTML preview',
  'settings.htmlPreview.note': 'When off, the file panel shows no "open in the sandbox" entry',
  'settings.maxEditableBytes': 'Editor size limit (bytes)',
  'settings.pageBytes': 'Paged preview bytes per page',
  'settings.lede': 'Deployment configuration for the files component: size limits, page size and sandboxed HTML preview. These come from the patch line that loads the component (the config: section), not this page. Adjust word wrap and default open mode under Editor preferences.',
  'settings.effectiveConfiguration': 'Effective configuration',
  'settings.readOnly': 'Read-only',
  'settings.yes': 'Yes',
  'settings.no': 'No',
  'settings.hint': 'These come from host configuration; restart the plugin row after changing them.',

  // ── IDE config: the editor domain (shared by the files / keymap sections) ──
  // The domain label / description are locale keys in the declarations (present in
  // all 8 dictionaries); the domain is named differently from its sections, so the
  // left nav shows "Editor" with "Files" and "Keymap" inside.
  'domain.editor': 'Editor',
  'domain.editor.description': 'Editor settings for files and the keymap.',

  'preview.imageFailed': 'Image failed to load',
  'common.retry': 'Retry',
  'common.copied': 'Copied',
  'common.close': 'Close',
  'tree.expandAll': 'Expand All',
  'tree.expandAll.limit': 'Too much to expand at once: stopped after {count} folders; open the rest individually',
  'tree.locateOpened': 'Reveal Open File',
  'tree.locateOpened.none': 'No file is open in the editor',
  'tree.revealInFolder.noRoot': 'Workspace root is unknown, so the item cannot be shown in the folder',
  'tree.revealInFolder.failed': 'The system did not accept the reveal request',
  'tree.revealInFolder': 'Show in folder',

  // ── Search window (ticket 03: All / Files vertical slice) ─────
  'search.tab.all': 'All',
  'search.tab.classes': 'Classes',
  'search.tab.files': 'Files',
  'search.shortcuts': '↑↓ select · Enter open · Esc close · Tab switch tabs',
  'search.tab.text': 'Text',
  'search.placeholder.all': 'Type a file name or content to find…',
  'search.placeholder.classes': 'Type a class name…',
  'search.placeholder.files': 'Type a file name…',
  'search.placeholder.text': 'Type content to find in files…',
  'search.status.count': '{count} results',
  'search.status.loading': 'Searching…',
  'search.status.noSession': 'No active session',
  'search.status.buildingIndex': 'Building index… (showing results found so far)',
  'search.status.noRoot': 'The workspace root is not resolved yet',
  'search.status.error': 'One data source did not respond; other results are unaffected',
  'search.status.declarationLoading': 'Building the declaration index… (showing file-name results first)',
  'search.status.declarationTruncated': 'The declaration index covers only the first {count} declarations',
  'search.status.declarationQuota': 'The declaration index covers only the first {count} declarations, including {languages}',
  'search.status.declarationQuotaEntry': '{language}: {count}',
  'search.status.declarationUnavailable': 'This host does not support the declaration index (searching file names only)',
  'search.building.declarationTitle': 'Building the declaration index',
  'search.building.declarationProgress': 'Scanned {count} files',
  'search.text.truncated': 'Only part is shown (too many hits)',
  'search.text.incomplete': 'Timed out; results may be incomplete',
  'search.empty.none': 'No matching results',
  'search.action.more': 'View all {count}',
  'search.command.gotoFile': 'Go to File',
  'search.command.open': 'Search Everywhere',
  'search.open.jdtUnavailable': 'Cannot open this class target: it has no recognized workspace path or class-source URI',
  'search.status.languageIndexing': 'The language service is indexing; results may be incomplete',

  // Run / debug menu on the editor gutter (ticket 02; three items, unavailable
  // actions are omitted rather than rendered disabled).
  "run.menu.run": "Run",
  "run.menu.debug": "Debug",
  "run.menu.hint": "↑↓ to choose · Enter to launch · Esc to close",
  "run.menu.aria": "Run / debug actions for this entry point",
  "run.menu.openConfig": "Open run configuration",
  "run.menu.openConfigUnsupported": "The installed runs component cannot open run configurations yet (update it and retry)",
  // Jar / JDK class source tab (ticket 13).
  "classfile.readonly": "Read-only",
  "classfile.loading": "Reading class sources…",
  "classfile.oldHost": "This host version cannot read jar / JDK sources yet (the javaClassFile endpoint is missing). Update devtools-runs and retry.",
  "classfile.noApi": "The Java language service is unavailable (devtools-runs is not installed or jdtls is stopped).",
  "classfile.outline": "Class outline",
  "classfile.refresh": "Reload",
  "classfile.download": "Download sources",
  "classfile.downloadUnavailable": "No Maven download entry is available (dsh-ide-lang-java is not installed or its Maven pane is not loaded)",
  "classfile.downloadStarted": "Downloading sources (progress appears in the run instances); this tab refreshes automatically",
  "classfile.downloadFailed": "Could not start the download: {reason}",
  "classfile.noSource": "No source was returned: {reason}",
  "classfile.noSourceGeneric": "No source was returned (this class has no source archive attached)",
  "classfile.noReason": "The language service did not explain why; try downloading sources and reloading.",
  "classfile.timeout": "Sources are still missing after the download; wait for Maven to finish, then click Reload",
  // Source subtitle for external read-only documents (ticket 05).
  "document.origin.server": "From the language service",
  "document.origin.toolchain": "Bundled with the toolchain",
  "document.origin.dependency": "Project dependency",
  // Rename symbol (Shift+F6).
  "keymap.editor.renameSymbol": "Rename Symbol",
  "keymap.editor.refactor": "Refactor…",
  "editor.callHierarchy": "Call Hierarchy",
  "editor.typeHierarchy": "Type Hierarchy",
  "hierarchy.title.call": "Call Hierarchy",
  "hierarchy.title.type": "Type Hierarchy",
  "hierarchy.close": "Close",
  "hierarchy.incoming": "Callers",
  "hierarchy.outgoing": "Callees",
  "hierarchy.supertypes": "Supertypes",
  "hierarchy.subtypes": "Subtypes",
  "hierarchy.loading": "Loading…",
  "hierarchy.empty": "No related entries",
  "hierarchy.error": "Hierarchy request failed: {reason}",
  "hierarchy.none": "There is no hierarchy symbol at the caret",
  "hierarchy.unavailable": "No language service is available for this file (or the workspace root is unknown)",
  "hierarchy.expand": "Expand",
  "hierarchy.collapse": "Collapse",
  "editor.safeDelete": "Safe Delete…",
  "safeDelete.noSymbol": "No safely deletable symbol at caret",
  "safeDelete.unsupportedKind": "Safe Delete is not supported for symbol kind: {kind}",
  "safeDelete.cannotVerify": "Could not verify references; nothing was deleted: {reason}",
  "safeDelete.hasUsages": "\"{name}\" still has {count} reference(s); nothing was deleted",
  "safeDelete.deleted": "Safely deleted \"{name}\"",
  "safeDelete.changed": "The document changed during verification; nothing was deleted",
  "safeDelete.applyFailed": "Delete failed: {reason}",
  "safeDelete.unavailable": "No language service is available for this file (or the workspace root is unknown)",
  "symbol.renamePrompt": "New name",
  "symbol.renameConfirm": "Rename",
  "symbol.renameCancel": "Cancel",
  "symbol.renameWorking": "Renaming…",
  "symbol.renameEmpty": "Enter a new symbol name",
  "symbol.renameNoSymbol": "There is no renameable symbol at the caret",
  "symbol.renameUnsupported": "The current language service does not support rename symbol",
  "symbol.renameUnavailable": "Language service unavailable: {p1}",
  "symbol.renameFailed": "Rename failed",
  "symbol.renameNoChanges": "No rename edits were produced",
  "symbol.renameApplied": "Renamed ({p1} files, {p2} edits)",
  // Local History.
  "editor.localHistory": "Local History…",
  "history.title": "Local History",
  "history.loading": "Loading local history…",
  "history.empty": "No local history for this file yet.",
  "history.empty.hint": "Older versions are kept here after you save changes.",
  "history.listLabel": "History versions",
  "history.entry.summary": "{size} · {hash}",
  "history.entry.reason.save": "Backup before save",
  "history.entry.reason.restore": "Backup before restore",
  "history.detail.placeholder": "Select a version on the left.",
  "history.detail.loading": "Loading snapshot…",
  "history.tab.diff": "Compare with current",
  "history.tab.content": "Snapshot content",
  "history.diff.label": "Differences between the history version and current editor content",
  "history.diff.summary": "Current vs. history: +{added} lines added, -{removed} lines removed",
  "history.diff.empty": "No differences from the current content.",
  "history.diff.truncated": "Too many differences; showing the first {shown} of {total} rows.",
  "history.content.label": "History snapshot (read-only)",
  "history.content.empty": "(empty file)",
  "history.restore": "Restore this version",
  "history.restore.confirmTitle": "Restore this history version?",
  "history.restore.confirmBody":
    "The current file will be overwritten by this history version. The current disk content is saved to local history first. Unsaved editor changes will be lost.",
  "history.restore.confirm": "Restore",
  "history.restore.cancel": "Cancel",
  "history.restore.restoring": "Restoring…",
  "history.restore.done": "Restored this history version. The previous content was saved to local history.",
  "history.error.expired": "This history version has expired or was removed and cannot be read.",
  "history.error.corrupt": "This history snapshot is corrupt or missing its content file and cannot be read or restored.",
  "history.error.unavailable": "Local history is unavailable (host plugin not loaded or too old).",
  "history.error.load": "Could not load local history: {reason}",
  "history.error.restore": "Could not restore the history version: {reason}",
  // Test gutter beside line numbers.
  "test.run": "Run test",
  "test.running": "Running test",
  "test.cancelling": "Cancelling test",
  "test.passed": "Test passed",
  "test.failed": "Test failed",
  "test.skipped": "Test skipped",
  "test.cancelled": "Test cancelled",
  "test.cancel": "Cancel run",
  "test.saveFailed": "Save failed; the test was not run",
  "test.unavailable": "This test cannot run yet; save the file and try again",
  // Agent collaboration (G1: open in IDE / Follow Agent).
  "openInIde.menu": "Open in IDE Editor",
  "openInIde.outsideWorkspace": "Cannot open in the IDE editor: the file is outside the current workspace ({path})",
  "openInIde.noRoot": "Cannot open in the IDE editor: the workspace root is not resolved yet",
  "openInIde.failed": "Could not open the file in the IDE editor",
  "openInIde.dirty": "Opened in the IDE editor without reloading from disk because it has unsaved changes: {path}",
  "follow.toggle.label": "Follow",
  "follow.toggle.on": "Follow Agent: on — click to turn off",
  "follow.toggle.off": "Follow Agent: off — click to turn on",
  "follow.dirtyNotice": "Agent changed {path}, which has unsaved changes; it was not reloaded.",
  "follow.unavailable": "The session service is not ready yet; Follow Agent is unavailable",

  // Inline Assistant (selection AI rewrite).
  "keymap.editor.inlineAssist": "Rewrite selection with AI",
  "inlineAssist.toolbar": "Rewrite selection with AI",
  "inlineAssist.unavailable": "Inline Assistant is unavailable (no model service, or turned off in the IDE configuration)",
  "inlineAssist.title": "Inline Assistant",
  "inlineAssist.close": "Close",
  "inlineAssist.promptLabel": "Tell the AI how to rewrite the selected code",
  "inlineAssist.promptPlaceholder": "e.g. extract into a function, or convert to async/await",
  "inlineAssist.promptHint": "Only the selection (or the current line) is replaced; preview the diff before applying. Cancel never writes to disk.",
  "inlineAssist.generate": "Generate",
  "inlineAssist.regenerate": "Regenerate",
  "inlineAssist.generating": "Generating…",
  "inlineAssist.cancel": "Cancel",
  "inlineAssist.apply": "Apply",
  "inlineAssist.applying": "Applying…",
  "inlineAssist.applied": "Inline Assistant edit applied",
  "inlineAssist.previewTitle": "Preview changes",
  "inlineAssist.previewSummary": "Replaces selection: +{added} lines, -{removed} lines",
  "inlineAssist.previewEmpty": "No changes",
  "inlineAssist.previewTruncated": "Diff too long; showing the first {shown} of {total} lines",
  "inlineAssist.diffLabel": "Selection change preview",
  "inlineAssist.error.noModel": "No model service is available on this host; Inline Assistant cannot run.",
  "inlineAssist.error.disabled": "Inline Assistant is turned off in the IDE configuration.",
  "inlineAssist.error.noRoute": "No model route is available. Select a model in the session, or configure one for Inline Assistant.",
  "inlineAssist.error.emptyOutput": "The model returned no usable replacement text.",
  "inlineAssist.error.tooLarge": "The selected text is too large to rewrite at once. Select a smaller range and try again.",
  "inlineAssist.error.canceled": "Generation was canceled.",
  "inlineAssist.error.timeout": "Generation timed out. Try again.",
  "inlineAssist.error.providerError": "The model call failed: {detail}",
  "inlineAssist.error.truncatedOutput": "The model hit its output limit, so the result is incomplete and was not applied. Try a smaller selection or a simpler instruction.",
  "inlineAssist.error.invalidInput": "The request is invalid. Check the instruction and selection.",
  "inlineAssist.error.transport": "The Inline Assistant request failed: {detail}",
  "inlineAssist.error.stale": "The document changed while generating, so the result was not applied. Generate again.",
  "inlineAssist.error.externalChange": "The file on disk changed externally, so the result was not applied. Reload or generate again.",
  "inlineAssist.error.conflict": "The file is open in multiple panes with different contents, so the result was not applied. Save or close one pane first.",
  "inlineAssist.error.noSave": "The edit was applied to the editor, but no save entry is available. Save the file manually.",
  "inlineAssist.error.saveFailed": "The edit was applied to the editor, but saving failed: {detail}. Save manually or check the error banner.",
  "inlineAssist.error.noSelection": "Select some code in the editor first, or place the cursor on a non-empty line.",
  "inlineAssist.error.readOnly": "Inline Assistant is not available in read-only editors.",
  "inlineAssist.error.noIdentity": "This editor is not linked to a workspace file, so Inline Assistant is unavailable.",
  "inlineAssist.error.closed": "The editor was closed, so Inline Assistant was canceled.",
  "inlineAssist.error.noChange": "The model returned the same content as the selection; there is nothing to apply.",
  "inlineAssist.error.unknown": "Inline Assistant failed.",
}

/**
 * 键位对账：`T` 的键集必须与 {@link zh} **完全相等**。
 *
 * `Record<Key, string>` 只能拦住「缺键」；多出来的键在结构类型下是合法的，会
 * 悄悄躺进字典、永远不会被用到。这里把「多键」也变成编译错误：
 * 键集相等 → `unknown`（与 `Record` 相交后毫无影响）；不等 → `never`。
 */
type SameKeySet<T> = [keyof T] extends [FilesLocaleKey]
  ? [FilesLocaleKey] extends [keyof T]
    ? unknown
    : never
  : never

/**
 * 宿主内置的另外六种语言（zh / en 之外）。
 *
 * 每份字典都用 `Record<Key, string> & SameKeySet<…>` 收口：**缺一条 / 多一条键都是
 * 编译错误**，和 {@link en} 同一套约束。译文由生成脚本写入，这里不手改。
 */
export const ja: Record<FilesLocaleKey, string> & SameKeySet<typeof jaDict> = jaDict
export const es: Record<FilesLocaleKey, string> & SameKeySet<typeof esDict> = esDict
export const fr: Record<FilesLocaleKey, string> & SameKeySet<typeof frDict> = frDict
export const de: Record<FilesLocaleKey, string> & SameKeySet<typeof deDict> = deDict
export const ru: Record<FilesLocaleKey, string> & SameKeySet<typeof ruDict> = ruDict
export const pt: Record<FilesLocaleKey, string> & SameKeySet<typeof ptDict> = ptDict

/** 新增语言的 id；顺序固定与宿主语言列表一致（ja, es, fr, de, ru, pt）。 */
export type ExtraLocaleId = 'ja' | 'es' | 'fr' | 'de' | 'ru' | 'pt'

/**
 * 新语言字典表：`client/index.tsx` 按这个顺序逐个
 * `locale.register(NS, language, dictionary)`（每种语言一个 `ctx.effect`）。
 */
export const EXTRA_LOCALES: readonly (readonly [ExtraLocaleId, Record<FilesLocaleKey, string>])[] = [
  ['ja', ja],
  ['es', es],
  ['fr', fr],
  ['de', de],
  ['ru', ru],
  ['pt', pt],
]

/** 当前生效的翻译函数；`installLocale()` 之前是 undefined。 */
let bound: ((key: FilesLocaleKey, params?: Record<string, unknown>) => string) | undefined

/**
 * 把 locale 服务绑上来（在 client 入口 `apply()` 里调一次）。
 * @param runtime - 客户端 locale 服务。
 */
export function installLocale(runtime: LocaleRuntime): void {
  bound = runtime.bind(NS)
}

/**
 * 取一条文案。
 *
 * ⚠️ 不要在模块顶层把结果存进常量 —— 那样语言切换后不会更新。
 * @param key - 字典键（拼错是编译错误）。
 * @param params - `{name}` 模板参数。
 * @returns 当前语言下的文案。
 */
function fill(template: string, params?: Record<string, unknown>): string {
  if (params === undefined) return template
  return template.replace(/\{(\w+)\}/g, (_match, name: string) => String(params[name] ?? ''))
}

export function t(key: FilesLocaleKey, params?: Record<string, unknown>): string {
  if (bound === undefined) return fill(zh[key], params)
  return bound(key, params)
}
