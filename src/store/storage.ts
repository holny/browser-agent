// A value in chrome.storage with a cache and listeners, kept live across the extension's pages. Ported from the
// current Nanobrowser's `createStorage` (src/storage/lib/base/base.ts), reduced to what this extension uses.
export type StorageArea = 'local' | 'session';

export interface Storage<D> {
  get(): Promise<D>;
  set(value: D | ((previous: D) => D | Promise<D>)): Promise<void>;
  /** The last value read or written; null before the first read. */
  getSnapshot(): D | null;
  subscribe(listener: () => void): () => void;
}

export function createStorage<D>(
  key: string,
  fallback: D,
  options: { area?: StorageArea; liveUpdate?: boolean; merge?: (stored: unknown) => D } = {},
): Storage<D> {
  const area = options.area ?? 'local';
  let cache: D | null = null;
  let listeners: Array<() => void> = [];
  const read = (raw: unknown): D => {
    if (options.merge) return options.merge(raw);
    // 无存储时交出 fallback 的副本：fallback 是共享的模块级对象，原样返回会让任何
    // 调用方对 get() 结果的原地修改永久毒化 fallback（跨测试/跨调用泄漏）。
    if (raw === undefined)
      return typeof fallback === 'object' && fallback !== null ? (structuredClone(fallback) as D) : fallback;
    return raw as D;
  };
  const emit = () => listeners.forEach(listener => listener());
  const chromeStorage = () => globalThis.chrome?.storage?.[area];

  const get = async (): Promise<D> => {
    const stored = await chromeStorage()?.get([key]);
    cache = read(stored?.[key]);
    return cache;
  };

  const storage: Storage<D> = {
    get,
    async set(value) {
      const previous = cache ?? (await get());
      const next =
        typeof value === 'function' ? await (value as (previous: D) => D | Promise<D>)(previous) : (value as D);
      cache = next;
      await chromeStorage()?.set({ [key]: next });
      emit();
    },
    getSnapshot: () => cache,
    subscribe(listener) {
      listeners = [...listeners, listener];
      return () => {
        listeners = listeners.filter(l => l !== listener);
      };
    },
  };

  void get()
    .then(emit)
    .catch(() => undefined);
  if (options.liveUpdate) {
    chromeStorage()?.onChanged.addListener(changes => {
      if (!(key in changes)) return;
      cache = read(changes[key].newValue);
      emit();
    });
  }
  return storage;
}
