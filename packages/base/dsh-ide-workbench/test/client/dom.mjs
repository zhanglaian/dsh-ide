// 「不在浏览器里跑」的客户端模块需要的最小 DOM 桩。
//
// 与 `dsh-ide-files/test/client/dom.mjs` 同构。桩**只实现被测代码真的会调
// 的方法** —— 多写一个就多一处"测试过了但浏览器里不是这样"的风险。
//
// 这里比 files 那份多两样：
//   · `document.createElement` 要返回**能查属性、能挂事件**的元素（工作台会
//     建宿主层、写内联样式、绑拖动事件）；
//   · `document.documentElement.style.setProperty/removeProperty` —— 高度靠它写。

/**
 * 造一个够用的假元素。
 *
 * @returns 元素桩。
 */
export function fakeElement() {
  /** 事件监听器：type → Set。 */
  const listeners = new Map()
  const attributes = new Map()
  const element = {
    tagName: 'DIV',
    children: [],
    style: {
      setProperty(name, value) {
        attributes.set(`style:${name}`, value)
      },
      removeProperty(name) {
        attributes.delete(`style:${name}`)
      },
      getPropertyValue(name) {
        return attributes.get(`style:${name}`) ?? ''
      },
    },
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    setAttribute(name, value) {
      attributes.set(name, String(value))
    },
    getAttribute(name) {
      return attributes.get(name) ?? null
    },
    removeAttribute(name) {
      attributes.delete(name)
    },
    append(child) {
      element.children.push(child)
    },
    appendChild(child) {
      element.children.push(child)
      return child
    },
    remove() {},
    isConnected: true,
    textContent: '',
    innerHTML: '',
    className: '',
    clientWidth: 800,
    clientHeight: 200,
    querySelector: () => null,
    querySelectorAll: () => [],
    getBoundingClientRect: () => ({ top: 0, left: 0, right: 800, bottom: 200, width: 800, height: 200 }),
    addEventListener(type, handler) {
      if (!listeners.has(type)) listeners.set(type, new Set())
      listeners.get(type).add(handler)
    },
    removeEventListener(type, handler) {
      listeners.get(type)?.delete(handler)
    },
    /** 派发一个事件给所有监听器（测试用）。 */
    emit(type, event) {
      for (const handler of listeners.get(type) ?? []) handler(event)
    },
    /** 某个 type 上挂了几个监听器（验证解绑）。 */
    count(type) {
      return (listeners.get(type) ?? new Set()).size
    },
    /** 读一个属性（测试用）。 */
    attr(name) {
      return attributes.get(name) ?? null
    },
    setPointerCapture() {},
    releasePointerCapture() {},
    hasPointerCapture: () => false,
    focus() {},
    click() {},
  }
  return element
}

/**
 * 装全局 DOM。
 *
 * @returns `{ documentElement, body, created }`。
 */
export function installDom() {
  const documentElement = fakeElement()
  const body = fakeElement()
  const created = []
  const stored = new Map()

  globalThis.document = {
    documentElement,
    body,
    head: fakeElement(),
    createElement: (tag) => {
      const element = fakeElement()
      element.tagName = tag.toUpperCase()
      created.push(element)
      return element
    },
    createTextNode: () => ({}),
    getElementById: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener() {},
    removeEventListener() {},
  }
  globalThis.window = {
    innerWidth: 1200,
    innerHeight: 800,
    addEventListener() {},
    removeEventListener() {},
    getComputedStyle: () => ({ getPropertyValue: () => '', backgroundColor: 'rgb(0,0,0)', color: 'rgb(255,255,255)' }),
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    requestAnimationFrame: (callback) => setTimeout(() => { callback(0) }, 0),
    cancelAnimationFrame() {},
  }
  globalThis.localStorage = {
    getItem: (key) => stored.get(key) ?? null,
    setItem: (key, value) => {
      stored.set(key, String(value))
    },
    removeItem: (key) => {
      stored.delete(key)
    },
    key: (index) => [...stored.keys()][index] ?? null,
    get length() {
      return stored.size
    },
  }
  globalThis.getComputedStyle = globalThis.window.getComputedStyle
  globalThis.requestAnimationFrame = globalThis.window.requestAnimationFrame
  globalThis.cancelAnimationFrame = globalThis.window.cancelAnimationFrame
  Object.defineProperty(globalThis, 'navigator', {
    value: { clipboard: { writeText: async () => undefined } },
    configurable: true,
    writable: true,
  })
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  globalThis.MutationObserver = class {
    observe() {}
    disconnect() {}
    takeRecords() {
      return []
    }
  }
  globalThis.IntersectionObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  return { documentElement, body, created, stored }
}
