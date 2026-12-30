/**
 * 极小的 XML 扫描器（从 shared/detect 本地化的纯函数子集）。
 *
 * 只为了从 `pom.xml` 里抠出**项目级**的 `<modules>` 与直接子元素文本：带深度
 * 计数地扫标签，跳过注释 / CDATA / 处理指令 / DOCTYPE（profile 里的 `<modules>`
 * 在更深的位置，不会被误当成项目模块）。
 */

/** 一个标签的原始位置。 */
export interface XmlTag {
  readonly name: string
  readonly kind: 'open' | 'close' | 'self'
  readonly start: number
  readonly end: number
}

/** XML 预定义实体 + 数字实体。 */
const ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
}

/** 解开 XML 实体；不认识的保持原样。 */
export function decodeXml(text: string): string {
  return text.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (whole, body: string) => {
    if (body.startsWith('#x') || body.startsWith('#X')) {
      const code = Number.parseInt(body.slice(2), 16)
      return Number.isNaN(code) ? whole : String.fromCodePoint(code)
    }
    if (body.startsWith('#')) {
      const code = Number.parseInt(body.slice(1), 10)
      return Number.isNaN(code) ? whole : String.fromCodePoint(code)
    }
    return ENTITIES[body] ?? whole
  })
}

/** 扫出所有标签。 */
export function scanTags(xml: string): XmlTag[] {
  const tags: XmlTag[] = []
  let i = 0
  while (i < xml.length) {
    const lt = xml.indexOf('<', i)
    if (lt === -1) break
    if (xml.startsWith('<!--', lt)) {
      const close = xml.indexOf('-->', lt + 4)
      i = close === -1 ? xml.length : close + 3
      continue
    }
    if (xml.startsWith('<![CDATA[', lt)) {
      const close = xml.indexOf(']]>', lt + 9)
      i = close === -1 ? xml.length : close + 3
      continue
    }
    if (xml.startsWith('<?', lt) || xml.startsWith('<!', lt)) {
      const close = xml.indexOf('>', lt + 2)
      i = close === -1 ? xml.length : close + 1
      continue
    }
    let j = lt + 1
    let quote: string | undefined
    while (j < xml.length) {
      const ch = xml[j]
      if (quote !== undefined) {
        if (ch === quote) quote = undefined
      } else if (ch === '"' || ch === "'") {
        quote = ch
      } else if (ch === '>') {
        break
      }
      j += 1
    }
    if (j >= xml.length) break
    const inner = xml.slice(lt + 1, j)
    if (inner.startsWith('/')) {
      const name = inner.slice(1).trim()
      if (name !== '') tags.push({ name, kind: 'close', start: lt, end: j + 1 })
    } else {
      const selfClosing = inner.endsWith('/')
      const name = inner.replace(/\/$/, '').trim().split(/[\s]/, 1)[0] ?? ''
      if (name !== '') tags.push({ name, kind: selfClosing ? 'self' : 'open', start: lt, end: j + 1 })
    }
    i = j + 1
  }
  return tags
}

/** 取第一个**在指定深度打开**的 `<tag>` 的内层文本。 */
export function blockAtDepth(xml: string, tag: string, depth: number): string | undefined {
  const tags = scanTags(xml)
  let level = 0
  for (let index = 0; index < tags.length; index += 1) {
    const current = tags[index] as XmlTag
    if (current.kind === 'close') {
      level -= 1
      continue
    }
    if (level === depth && current.name === tag) {
      if (current.kind === 'self') return ''
      let inner = level + 1
      for (let k = index + 1; k < tags.length; k += 1) {
        const probe = tags[k] as XmlTag
        if (probe.kind === 'close') {
          inner -= 1
          if (inner === level) return xml.slice(current.end, probe.start)
        } else if (probe.kind === 'open') {
          inner += 1
        }
      }
      return xml.slice(current.end)
    }
    if (current.kind === 'open') level += 1
  }
  return undefined
}

/** 去掉所有标签，只留文本（再解实体、压空白）。 */
export function textOf(xml: string): string {
  return decodeXml(xml.replace(/<[^>]*>/g, '')).replace(/\s+/g, ' ').trim()
}

/** 取根元素的直接子元素文本。 */
export function directChildText(xml: string, tag: string): string | undefined {
  const block = blockAtDepth(xml, tag, 1)
  if (block === undefined) return undefined
  const text = textOf(block)
  return text === '' ? undefined : text
}

/** 项目级 `<modules>` 里的模块路径列表（相对 pom 所在目录，已去重）。 */
export function mavenModules(pom: string): string[] {
  const block = blockAtDepth(pom, 'modules', 1)
  if (block === undefined) return []
  const paths: string[] = []
  for (const match of block.matchAll(/<module\b[^>]*>([\s\S]*?)<\/module>/g)) {
    const raw = textOf(match[1] ?? '')
    if (raw === '') continue
    const normalized = raw.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '')
    if (normalized === '' || normalized === '.') continue
    if (!paths.includes(normalized)) paths.push(normalized)
  }
  return paths
}
