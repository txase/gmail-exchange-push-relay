import { all, sub, get, type Tag } from './codec.ts'
import { gmail, GmailNotFound } from './google.ts'
import { inView } from './inbox.ts'
import { valid, type Folder } from './folders.ts'
import type { Message } from './mail.ts'

export type Action = { kind: string; add?: string[]; drop?: string[]; special?: 'trash' | 'untrash' }
export function moveAction(from: Folder, to: Folder): Action | undefined {
  const a = from.label,
    b = to.label
  if (!a || !b || a === b || a === 'DRAFT' || b === 'DRAFT' || b === 'SENT') return
  if (a === 'TRASH') return b === 'INBOX' ? { kind: 'Restore to Inbox', special: 'untrash' } : undefined
  if (b === 'TRASH') return { kind: 'Move to Trash', special: 'trash' }
  if (b === 'STARRED') return { kind: 'Star', add: ['STARRED'] }
  if (b === 'ARCHIVE') return a === 'INBOX' ? { kind: 'Archive', drop: ['INBOX'] } : undefined
  if (a === 'SENT') return
  const drop = a === 'ARCHIVE' ? [] : [a]
  if (b === 'SPAM' && !drop.includes('INBOX')) drop.push('INBOX')
  return {
    kind: b === 'INBOX' ? 'Move to Inbox' : b === 'SPAM' ? 'Move to Junk' : 'Move to label',
    add: [b],
    drop,
  }
}
export function deleteAction(from: Folder, c: Tag): Action | undefined {
  if (!from.label || ['TRASH', 'DRAFT'].includes(from.label)) return
  if (from.id.startsWith('l')) return { kind: 'Remove label', drop: [from.label] }
  if (from.label === 'STARRED') return { kind: 'Remove star', drop: ['STARRED'] }
  // Never guess what an ambiguous Delete means. The client must request
  // Deleted Items explicitly. Permanent deletion has no implementation.
  const asMove = sub(c, 'DeletesAsMoves')
  if (
    asMove &&
    all(c, 'DeletesAsMoves').length === 1 &&
    !asMove.children.length &&
    asMove.page === 0 &&
    ['', '1'].includes(asMove.value)
  )
    return { kind: 'Move to Trash', special: 'trash' }
}
export function flagAction(op: Tag): Action | undefined {
  const app = sub(op, 'ApplicationData')
  if (
    !app ||
    app.page !== 0 ||
    op.page !== 0 ||
    all(op, 'ApplicationData').length !== 1 ||
    !app.children.length
  )
    return
  const add: string[] = [],
    drop: string[] = []
  const keys = new Set<string>()
  for (const field of app.children) {
    if (field.page !== 2 || keys.has(field.name)) return
    keys.add(field.name)
    if (field.name === 'Read' && ['0', '1'].includes(field.value) && !field.children.length) {
      ;(field.value === '1' ? drop : add).push('UNREAD')
    } else if (field.name === 'Flag') {
      const status = get(field, 'Status', field.children.length ? '' : '0')
      if (!['0', '1', '2'].includes(status) || field.value) return
      ;(status === '2' ? add : drop).push('STARRED')
    } else return
  }
  return { kind: keys.has('Flag') ? 'Change star' : 'Read status', add, drop }
}
type Info = { id: string; labelIds?: string[] }
export async function changeLabels(m: Message, action: Action, token: string, active: () => boolean) {
  if (!m.label || !m.remote || !valid(m.remote) || m.label === 'DRAFT') return
  const path = 'messages/' + m.remote
  const getInfo = () => gmail<Info>(token, path + '?format=minimal&fields=id,labelIds')
  let before: Info
  try {
    before = await getInfo()
  } catch (e) {
    if (e instanceof GmailNotFound) return
    throw e
  }
  // Gmail can omit an empty repeated field for an archived message
  // which has no user or system labels left.
  if (m.label === 'ARCHIVE' && before.labelIds === undefined) before.labelIds = []
  if (before.id !== m.remote || !before.labelIds || !inView(m.label, before.labelIds)) return
  if (before.labelIds.includes('DRAFT') || (action.kind === 'Archive' && before.labelIds.includes('SENT')))
    return
  let current = before
  async function post(suffix: string, data: object) {
    if (!active()) throw Error('Device changed')
    current = await gmail<Info>(token, path + '/' + suffix + '?fields=id,labelIds', data)
    if (current.id !== m.remote) throw Error('Unconfirmed Gmail operation')
  }
  if (action.special) {
    await post(action.special, {})
    if (!current.labelIds) current = await getInfo()
    if (
      current.id !== m.remote ||
      (current.labelIds ?? []).includes('TRASH') !== (action.special === 'trash')
    )
      throw Error('Trash state changed')
    if (action.special === 'untrash' && !current.labelIds?.includes('INBOX'))
      await post('modify', { addLabelIds: ['INBOX'] })
  } else {
    const add = (action.add ?? []).filter((x) => !before.labelIds!.includes(x))
    const drop = (action.drop ?? []).filter((x) => before.labelIds!.includes(x))
    if (add.length || drop.length)
      await post('modify', {
        ...(add.length ? { addLabelIds: add } : {}),
        ...(drop.length ? { removeLabelIds: drop } : {}),
      })
  }
  if (!active() || current.id !== m.remote) throw Error('Mailbox changed')
  const labels = current.labelIds ?? []
  if (
    action.add?.some((x) => !labels.includes(x)) ||
    action.drop?.some((x) => labels.includes(x)) ||
    (action.special === 'untrash' && !labels.includes('INBOX'))
  )
    throw Error('Label update unconfirmed')
  return labels
}
