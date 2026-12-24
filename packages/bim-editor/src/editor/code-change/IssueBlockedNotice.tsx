'use client'

import type { ReissueCheck } from '@permitzip/bim-sheets'
import { CheckNotice } from './CheckNotice'

/** What an issue-time check found, for hosts that ran the full check themselves. */
export function IssueBlockedNotice({ check }: { readonly check: ReissueCheck }) {
  return <CheckNotice check={check} />
}
