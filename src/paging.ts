import { get, sub, type Tag } from './codec.ts'

// Match the iPhone Sync shape for the current date range.
export function matches(n: Tag, filter = 2) {
  const names = (t: Tag | undefined) => t?.children.map((x) => x.name).join(' ')
  const opt = sub(n, 'Options')
  const body = sub(opt, 'BodyPreference')
  return (
    n.page === 0 &&
    names(n) === 'SyncKey CollectionId GetChanges WindowSize Options' &&
    get(n, 'GetChanges') === '' &&
    get(n, 'WindowSize') === '25' &&
    names(opt) === 'FilterType MIMETruncation Conflict MIMESupport BodyPreference' &&
    get(opt, 'FilterType') === String(filter) &&
    get(opt, 'MIMETruncation') === '1' &&
    get(opt, 'Conflict') === '0' &&
    get(opt, 'MIMESupport') === '0' &&
    body?.page === 17 &&
    names(body) === 'Type TruncationSize' &&
    get(body, 'Type') === '1' &&
    get(body, 'TruncationSize') === '500'
  )
}
