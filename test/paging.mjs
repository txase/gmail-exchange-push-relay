import { A, B } from '../src/mail.ts'

// The recorded iOS 3-day Sync, reconstructed only from its protocol fields.
export function phonePull(folder, key, filter = 2) {
  return A(
    'Collection',
    A('SyncKey', key),
    A('CollectionId', folder),
    A('GetChanges'),
    A('WindowSize', 25),
    A(
      'Options',
      A('FilterType', filter),
      A('MIMETruncation', 1),
      A('Conflict', 0),
      A('MIMESupport', 0),
      B('BodyPreference', B('Type', 1), B('TruncationSize', 500)),
    ),
  )
}
