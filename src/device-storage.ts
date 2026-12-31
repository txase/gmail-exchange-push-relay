// A login owns folder cursors, draft bindings, delivery acknowledgements
// and search handles. OAuth, quota and device-keyed send receipts stay
// in the parent mailbox, so a second device cannot double its allowance.
export function deviceStorage(root: SyncKvStorage, device: string): SyncKvStorage {
  const prefix = 'device:' + device + ':'
  return {
    get<T>(key: string) {
      return root.get<T>(prefix + key)
    },
    put(key, value) {
      root.put(prefix + key, value)
    },
    delete(key) {
      return root.delete(prefix + key)
    },
    *list<T>(options: SyncKvListOptions = {}): Iterable<[string, T]> {
      const params = { ...options, prefix: prefix + (options.prefix ?? '') }
      for (const name of ['start', 'startAfter', 'end'] as const)
        if (options[name] !== undefined) params[name] = prefix + options[name]
      for (const [key, value] of root.list<T>(params)) yield [key.slice(prefix.length), value]
    },
  }
}
