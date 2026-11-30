import { JSDOM } from 'jsdom'

const DOM_GLOBALS = [
  'document',
  'HTMLElement',
  'MutationObserver',
  'Node',
  'navigator',
  'window',
]

export function installReactDomTestEnvironment(options = {}) {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', {
    url: 'https://react-test.example.test/',
  })
  const descriptors = new Map()
  const remember = (name) => {
    descriptors.set(name, Object.getOwnPropertyDescriptor(globalThis, name))
  }
  const define = (name, value) => {
    remember(name)
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value })
  }

  for (const name of DOM_GLOBALS) define(name, dom.window[name])
  define('getComputedStyle', dom.window.getComputedStyle.bind(dom.window))
  define('IS_REACT_ACT_ENVIRONMENT', true)
  if (options.fetch) {
    define('fetch', options.fetch)
    dom.window.fetch = options.fetch
  }

  let restored = false
  return Object.freeze({
    dom,
    restore() {
      if (restored) return
      restored = true
      dom.window.close()
      for (const [name, descriptor] of [...descriptors].reverse()) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor)
        else Reflect.deleteProperty(globalThis, name)
      }
    },
  })
}
