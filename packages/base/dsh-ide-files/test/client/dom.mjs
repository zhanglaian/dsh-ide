// 给「不在浏览器里跑」的客户端模块一份**够用的** DOM 桩。
//
// 为什么不用 jsdom：这个仓库的测试零依赖（`node --test`，没有 jsdom / happy-dom）。
// 而我们真正需要的只有四样：
//   · `document.querySelector` —— `tabs/store.ts` 靠它找内容区页签条；
//   · `localStorage` —— 展开态 / 换行偏好持久化；
//   · `MutationObserver` / `ResizeObserver` —— 模块级装监听器的地方；
//   · `getComputedStyle` —— xterm 主题读令牌。
//
// 桩**只实现被测代码真的会调的方法**，其余一律不写 —— 多写一个就多一处
// "测试过了但浏览器里不是这样"的风险。

/**
 * 造一个假的 DOM 元素。
 *
 * ⚠️ 是**对象字面量**（不是 class 实例）：`Object.keys()` 要能直接列出自己的可枚举
 * 字段 —— `marker.ts` 就是靠这个找 React 挂在节点上的 `__reactFiber$<rand>`。
 * 用 class 的话那些字段在原型上，`Object.keys` 看不到，测试会假绿。
 *
 * @returns 元素。
 */
export function fakeElement() {
  return {
    style: {},
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    setAttribute() {},
    getAttribute: () => null,
    removeAttribute() {},
    append() {},
    appendChild() {},
    remove() {},
    click() {},
    textContent: '',
    querySelectorAll: () => [],
    getBoundingClientRect: () => ({ top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 }),
  }
}

/**
 * 造一个可控的假 DOM。
 *
 * @returns `{ dom, reset }`：`dom` 上的字段可以在测试里直接改（例如挂一个假页签条）。
 */
export function installDom() {
  /** 页签条（`document.querySelector('[data-conversation-tabs]')` 的返回值）。 */
  const dom = { strip: undefined, stored: new Map(), observers: [] }

  const element = () => fakeElement()

  globalThis.document = {
    documentElement: element(),
    head: element(),
    body: element(),
    createElement: () => element(),
    createTextNode: () => ({}),
    querySelector: (selector) => (selector === '[data-conversation-tabs]' ? (dom.strip ?? null) : null),
    getElementById: () => null,
    querySelectorAll: () => [],
    addEventListener() {},
    removeEventListener() {},
  }
  globalThis.window = {
    addEventListener() {},
    removeEventListener() {},
    getComputedStyle: () => ({ getPropertyValue: () => '' }),
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    requestAnimationFrame: (callback) => setTimeout(() => { callback(0) }, 0),
    cancelAnimationFrame() {},
    open() {},
  }
  globalThis.localStorage = {
    getItem: (key) => dom.stored.get(key) ?? null,
    setItem: (key, value) => {
      dom.stored.set(key, String(value))
    },
    removeItem: (key) => {
      dom.stored.delete(key)
    },
    key: (index) => [...dom.stored.keys()][index] ?? null,
    get length() {
      return dom.stored.size
    },
  }
  // ⚠️ Node 24 的 `globalThis.navigator` 是**只读 getter**（内置的 Navigator），
  //    直接赋值会抛 `Cannot set property navigator`。要覆盖只能 `defineProperty`。
  Object.defineProperty(globalThis, 'navigator', {
    value: { clipboard: { writeText: async () => undefined } },
    configurable: true,
    writable: true,
  })
  globalThis.getComputedStyle = globalThis.window.getComputedStyle
  globalThis.requestAnimationFrame = globalThis.window.requestAnimationFrame
  globalThis.MutationObserver = class {
    constructor(callback) {
      dom.observers.push(callback)
    }
    observe() {}
    disconnect() {}
    takeRecords() {
      return []
    }
  }
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  globalThis.IntersectionObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  return { dom }
}

/**
 * 造一个假页签条。
 *
 * @param labels - 页签文本（`{label, selected}`）。
 * @returns `{ strip, clicked }` —— `clicked` 会记录被点过的文本。
 */
export function fakeStrip(labels) {
  const clicked = []
  // ⚠️ 点击要**真的改变选中态**：真实页签条点一下之后 `aria-selected` 就翻过来了，
  //    桩里不翻的话"已经选中就不重复点"这条永远测不出来（会假绿）。
  const buttons = labels.map(({ label, selected }) => ({
    textContent: label,
    _selected: selected,
    getAttribute(name) {
      return name === 'aria-selected' && this._selected ? 'true' : null
    },
    click() {
      clicked.push(label)
      for (const button of buttons) button._selected = button.textContent === label
    },
  }))
  return { strip: { querySelectorAll: () => buttons }, clicked, buttons }
}
