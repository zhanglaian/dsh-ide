/**
 * 运行实例**来源**的展示文案（票 04 / ADR-0006）。
 *
 * 宿主只存机读的 `origin.source`（`gutter` / `run-config` / …）；中文、English
 * 或其它七种语言的叫法全部在这里由 `t()` 翻译。这样加一个语言不用动宿主契约，
 * 也避免把中文写进落盘记录（用户换语言后历史记录会变成另一种语言，很怪）。
 */
import type { RunOrigin, RunOriginSource } from '../contract.js'
import { t, type RunsLocaleKey } from './locale/index.js'

/** 来源种类 → 文案键。 */
const ORIGIN_KEYS: Readonly<Record<RunOriginSource, RunsLocaleKey>> = {
  gutter: 'origin.gutter',
  'run-config': 'origin.run-config',
  services: 'origin.services',
  maven: 'origin.maven',
  gradle: 'origin.gradle',
  ai: 'origin.ai',
  unknown: 'origin.unknown',
}

/**
 * 来源种类的**可读名称**。
 * @param source - 机读来源。
 * @returns 当前语言的名称。
 */
export function originSourceLabel(source: RunOriginSource): string {
  return t(ORIGIN_KEYS[source])
}

/**
 * 一条来源的标签；没有来源（旧记录）按 `unknown` 显示。
 * @param origin - 来源；undefined = 旧记录。
 * @returns 当前语言的名称。
 */
export function originLabelOf(origin: RunOrigin | undefined): string {
  return originSourceLabel(origin?.source ?? 'unknown')
}

/**
 * 行内展示的完整来源（`label` 只是补充，不替换本地化名称）。
 *
 * 例：`Maven`、`编辑器 gutter · src/main/java/App.java`。
 * @param origin - 来源。
 * @returns 一行文本。
 */
export function originDetailOf(origin: RunOrigin | undefined): string {
  const name = originLabelOf(origin)
  const extra = origin?.label
  return extra === undefined || extra.trim() === '' ? name : `${name} · ${extra}`
}

/**
 * 行内展示的**短**来源（列表行很窄，只给本地化名称）。
 * @param origin - 来源。
 * @returns 短文本。
 */
export function originChipOf(origin: RunOrigin | undefined): string {
  return originLabelOf(origin)
}
