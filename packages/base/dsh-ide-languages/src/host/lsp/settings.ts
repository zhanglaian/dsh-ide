/**
 * `workspace/configuration` 的 section 取值（与 v1 同口径）。
 *
 * - section 缺失/空串 → 整份设置；
 * - 点号路径（`python.analysis`）→ 逐层取值；
 * - 有直接同名键（含点号的 key）优先；
 * - 取不到 → `{}`（空配置对象比 null 宽容，服务端 `get(section, {})` 不会炸）。
 */

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 按 section 从设置对象里取值。 */
export function configurationValueOf(settings: Readonly<Record<string, unknown>>, section: unknown): unknown {
  if (typeof section !== 'string' || section.trim() === '') return settings
  if (Object.prototype.hasOwnProperty.call(settings, section)) return settings[section]
  let current: unknown = settings
  for (const part of section.split('.').filter((item) => item !== '')) {
    if (!isPlainObject(current) || !Object.prototype.hasOwnProperty.call(current, part)) return {}
    current = current[part]
  }
  return current === undefined ? {} : current
}
