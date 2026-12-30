/**
 * 「启动管理」面板的**折叠头**（「运行中」/「发现的启动项」共用一颗）。
 *
 * ## 用户口径（2026-10，四轮才收敛，别改回去）
 *
 * 1. 第一轮：折叠头是 11px 三级灰的纯文字，用户说「字体太不显眼，谁知道那里可以展开」；
 * 2. 第二轮试了 git 面板「图表」那种**大标题条**（13px 粗体 + 悬停底色 + 分隔线 +
 *    行尾右对齐提示），被当场否掉 ——「恢复成之前的小字一行」「折叠头文字靠左」，
 *    随后补一句「折叠头文字可以加粗」；
 * 3. 第三轮：按"小字一行 + 靠左 + 加粗"改完，用户又说
 *    **「折叠头的字体怎么比内部还小，图标也是，优化」** —— 面板正文是 12px，
 *    折叠头只有 11px，那个文本三角 `▸` 更是小得看不见。
 *    于是定成 13px（比正文大一号）。
 * 4. 第四轮（现在）：用户看着截图说 **「这个折叠头文字太大了，缩小点。但是不能
 *    小于折叠里面的文字」** —— 13px 收成 **12px**（= 面板正文，仍**大于**折叠体里
 *    的 11px 行文字），字重 / 对齐 / 图标都不动。
 *
 * 所以最终规格 = **一行、靠左、加粗、12px、配 14px 的折叠图标**：
 *
 * | 项 | 值 | 为什么 |
 * | --- | --- | --- |
 * | 字号 | **12px**（折叠体里的行文字 11px） | 第四轮用户：「太大了，缩小点」，但**不能**小于内部文字 |
 * | 字重 | **700** | 用户：「折叠头文字可以加粗」 |
 * | 对齐 | `text-align: left` | 用户：「折叠头文字靠左」 |
 * | 图标 | 平台 `IconChevron*`，**14px** | 用户：「图标也是（太小）」；原来是 11px 的文本三角 |
 * | 布局 | 一行、无边框、无悬停底色、**无行尾提示** | 用户否掉了"标题左 + 提示右"那种 |
 *
 * ⚠️ 别再往上加装饰（底色 / 分隔线 / 行尾提示 / 整行铺满）—— 那版被否过。
 * ⚠️ `data-runs-<hook>-toggle` 三个值对应**历史选择器**（三个旧探针都在用），
 *    改名会一次打红 `.scratch/pw-runs-plan.mjs` / `pw-runs-live.mjs` / `pw-term-launch.mjs`。
 */
import type { ReactNode } from 'react'
import {
  IconChevronDownOutlineRegular,
  IconChevronRightOutlineRegular,
} from '@deepseek-ai/dsh-client-ui-primitives'
import { t } from './locale/index.js'

/** 面板等宽小字，与 git 面板保持一致。 */
const MONO = 'var(--dsw-font-markdown-code-block-font-family, ui-monospace, monospace)'

/** 折叠头样式。 */
const S = {
  /** 分组容器：折叠头 + 行尾角标（「刚失败 N」）。 */
  groupHead: { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' },
  head: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '4px',
    background: 'none',
    border: 'none',
    padding: '3px 0',
    textAlign: 'left',
    cursor: 'pointer',
    color: 'var(--dsw-alias-label-tertiary)',
    fontSize: '12px',
    fontWeight: 700,
    fontFamily: MONO,
  },
  /** 14px 图标装在一个 16px 的方框里，和 12px 的文字光学对齐。 */
  chevron: {
    display: 'inline-flex',
    flex: 'none',
    alignItems: 'center',
    justifyContent: 'center',
    width: '16px',
    height: '16px',
    color: 'var(--dsw-alias-label-tertiary)',
  },
} as const

/** `SectionHead` 的 props。 */
export interface SectionHeadProps {
  /** 展开着没有。 */
  readonly open: boolean
  /** 完整文案（含数量），例如 `发现的启动项（17）`。 */
  readonly label: string
  /**
   * E2E 钩子 —— 渲染成 `data-runs-<hook>-toggle`。
   * ⚠️ 前三个值（`candidates` / `live` / `blocked`）是**历史选择器**，别改名
   *    （见文件头）；后三个是 P6 新面板的段（启动列表 / 项目树 / 诊断）。
   */
  readonly hook: 'candidates' | 'live' | 'blocked' | 'launch-list' | 'tree' | 'diagnostics'
  /** 行尾那一格（只有「运行中」用它放「刚失败 N」角标）。 */
  readonly trailing?: ReactNode
  readonly onToggle: () => void
}

/**
 * 一个折叠头。
 * @param props - 展开态、文案、E2E 钩子、行尾内容与折叠回调。
 */
export function SectionHead({ open, label, hook, trailing, onToggle }: SectionHeadProps): React.ReactElement {
  // ⚠️ 属性名带连字符：TS 对 JSX 里的 `data-*` 不做类型检查，所以这三条分支
  //    可以原样保留旧选择器（见 props.hook 的注释）。
  const hookAttrs =
    hook === 'candidates'
      ? { 'data-runs-candidates-toggle': '' }
      : hook === 'live'
        ? { 'data-runs-live-toggle': '' }
        : hook === 'blocked'
          ? { 'data-runs-blocked-toggle': '' }
          : { [`data-runs-${hook}-toggle`]: '' }
  return (
    <div style={S.groupHead} data-runs-group-head>
      <button
        type="button"
        style={S.head}
        data-runs-section-toggle={hook}
        data-runs-section-open={open ? 'true' : 'false'}
        aria-expanded={open}
        title={open ? t('section.collapse', { p1: label }) : t('section.expand', { p1: label })}
        onClick={onToggle}
        {...hookAttrs}
      >
        <span style={S.chevron}>
          {open ? <IconChevronDownOutlineRegular size={14} /> : <IconChevronRightOutlineRegular size={14} />}
        </span>
        <span>{label}</span>
      </button>
      {trailing}
    </div>
  )
}
