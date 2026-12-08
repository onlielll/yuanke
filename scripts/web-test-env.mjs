import { registerHooks } from "node:module";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith("@/")) {
      return { url: new URL(`../src/${specifier.slice(2)}.ts`, import.meta.url).href, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});
export const ls = new Map();
globalThis.localStorage = {
  getItem: key => ls.get(key) ?? null,
  setItem: (key, value) => ls.set(key, value),
  removeItem: key => ls.delete(key),
};

// Exercise the real Web API against isolated object stores. Transactions see
// the latest committed state and can be aborted between put and completion.
function memoryDb() {
  const stores = new Map();
  let queue = Promise.resolve();
  let abortStore;
  const db = {
    objectStoreNames: { contains: name => stores.has(name) },
    createObjectStore(name) {
      const values = new Map();
      stores.set(name, values);
      return { put: (v, k) => values.set(k, structuredClone(v)) };
    },
    transaction(names, mode) {
      const scope = Array.isArray(names) ? names : [names];
      const requests = [];
      let aborted = false;
      const enqueue = (store, operation) => {
        const req = {};
        requests.push(data => {
          req.result = operation(data.get(store));
          req.onsuccess?.();
        });
        return req;
      };
      const tx = {
        abort: () => { aborted = true; },
        objectStore: store => ({
          get: k => enqueue(store, data => structuredClone(data.get(k))),
          getAll: () => enqueue(store, data => structuredClone([...data.values()])),
          put: (v, k) => enqueue(store, data => data.set(k, structuredClone(v))),
          clear: () => enqueue(store, data => data.clear()),
        }),
      };
      queue = queue.then(() => {
        const data = new Map(scope.map(name => [name, structuredClone(stores.get(name))]));
        for (const request of requests) {
          if (aborted) break;
          request(data);
        }
        if (mode === "readwrite" && scope.includes(abortStore)) {
          aborted = true;
          abortStore = null;
        }
        if (aborted) return tx.onabort?.();
        if (mode === "readwrite") for (const [name, values] of data) stores.set(name, values);
        tx.oncomplete?.();
      });
      return tx;
    },
  };
  return {
    stores,
    abortNextWrite: name => { abortStore = name; },
    open() {
      const req = { result: db };
      queueMicrotask(() => {
        if (!stores.size) req.onupgradeneeded();
        req.onsuccess();
      });
      return req;
    },
  };
}

export const db = memoryDb();
globalThis.indexedDB = db;

// Configure a test browser through the same validation flow used by Settings.
export async function configureJcourseKey(t, api) {
  const validation = t.mock.method(globalThis, "fetch", async () =>
    Response.json({ id: 1, username: "student", role: "user" }));
  try {
    await api.saveJcourseKey("personal-test-key");
  } finally {
    validation.mock.restore();
  }
  t.after(() => api.deleteJcourseKey());
}
