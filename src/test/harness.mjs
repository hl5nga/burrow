// Lets `node --test` load the app's modules: Tauri and xterm are swapped for
// stubs, TypeScript is compiled as it loads, and there is just enough DOM.
// Import this first, then `await import()` the module under test.
import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const stubs = new URL("./stubs.mjs", import.meta.url).href;

registerHooks({
  resolve(specifier, context, next) {
    if (specifier.startsWith("@tauri-apps/") || specifier.endsWith("/terminal/session")) {
      return { url: stubs, shortCircuit: true };
    }
    if (specifier.startsWith(".") && !/\.(ts|mjs|js|json)$/.test(specifier)) {
      for (const tail of [".ts", "/index.ts"]) {
        const url = new URL(specifier + tail, context.parentURL);
        if (existsSync(fileURLToPath(url))) return { url: url.href, shortCircuit: true };
      }
    }
    return next(specifier, context);
  },
  load(url, context, next) {
    if (!url.endsWith(".ts") || url.includes("/node_modules/")) return next(url, context);
    const { outputText } = ts.transpileModule(readFileSync(fileURLToPath(url), "utf8"), {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
    });
    return { format: "module", source: outputText, shortCircuit: true };
  },
});

export class Element {
  children = [];
  dataset = {};
  style = {};
  hidden = false;
  className = "";
  textContent = "";
  classes = new Set();
  classList = {
    add: (...names) => names.forEach((n) => this.classes.add(n)),
    remove: (...names) => names.forEach((n) => this.classes.delete(n)),
    toggle: (name, on) => (on ? this.classes.add(name) : this.classes.delete(name)),
    contains: (name) => this.classes.has(name),
  };
  parentElement = null;
  adopt(nodes) {
    for (const node of nodes) {
      node.remove?.();
      node.parentElement = this;
    }
    return nodes;
  }
  append(...nodes) {
    this.children.push(...this.adopt(nodes));
  }
  appendChild(node) {
    this.append(node);
  }
  prepend(...nodes) {
    this.children.unshift(...this.adopt(nodes));
  }
  insertBefore(node, before) {
    this.adopt([node]);
    const at = this.children.indexOf(before);
    this.children.splice(at < 0 ? this.children.length : at, 0, node);
  }
  replaceChildren(...nodes) {
    this.children = this.adopt(nodes);
  }
  click() {
    this.onclick?.();
    this.listeners.click?.forEach((run) => run());
  }
  listeners = {};
  querySelector(selector) {
    return this.children.find((c) => `.${String(c.className).split(" ")[0]}` === selector) ?? null;
  }
  get lastElementChild() {
    return this.children.at(-1);
  }
  get nextSibling() {
    return null;
  }
  contains() {
    return false;
  }
  remove() {
    const siblings = this.parentElement?.children;
    if (siblings?.includes(this)) siblings.splice(siblings.indexOf(this), 1);
    this.parentElement = null;
  }
  focus() {}
  addEventListener(type, run) {
    (this.listeners[type] ??= []).push(run);
  }
  setAttribute() {}
  removeAttribute() {}
  scrollIntoView() {}
}

globalThis.window = globalThis;
globalThis.document = {
  createElement: () => new Element(),
  createTextNode: (text) => ({ textContent: text }),
  createElementNS: () => new Element(),
  body: new Element(),
  documentElement: new Element(),
  querySelector: () => null,
  addEventListener() {},
  hasFocus: () => false,
};
globalThis.__notifications = [];

/** A promise a test settles by hand. */
export function deferred() {
  let resolve, reject;
  const promise = new Promise((ok, fail) => {
    resolve = ok;
    reject = fail;
  });
  return { promise, resolve, reject };
}

/** Lets everything already queued run. */
export const settle = () => new Promise((r) => setImmediate(r));
