'use client'

import { z } from 'zod'
import type { TitleBlockRow } from '@permitzip/bim-kernel'
import type { EditorDataAnswer, EditorDataHost } from '@permitzip/bim-editor-host'
import { EditorServiceUnavailableError } from '@permitzip/bim-editor/host/unavailable'

/** A title block from the firm library, as the sheet dialog and Settings list it. */
export interface TitleBlockChoice {
  readonly id: string
  readonly name: string
  readonly paperName: string
  readonly row: TitleBlockRow
  readonly isDefault: boolean
}

export interface TitleBlockList {
  readonly choices: readonly TitleBlockChoice[]
  readonly defaultId: string | null
  readonly canWrite: boolean
}

const titleBlockList: z.ZodType<TitleBlockList> = z.looseObject({
  // Only checked to be objects, so one odd title block doesn't hide the others.
  choices: z.array(z.custom<TitleBlockChoice>((v) => typeof v === 'object' && v !== null, 'not a title block')),
  defaultId: z.string().nullable(),
  canWrite: z.boolean(),
})

async function readError(res: EditorDataAnswer): Promise<string> {
  const body: unknown = await res.json().catch((err: unknown) => {
    console.error('[title-blocks-client] error body was not JSON', err)
    return null
  })
  return body && typeof body === 'object' && 'error' in body && typeof body.error === 'string' ? body.error : `HTTP ${res.status}`
}

type TitleBlocksPort = EditorDataHost['titleBlocks']
const TITLE_BLOCKS = 'The title block library'

export async function loadTitleBlocksFrom(port: TitleBlocksPort): Promise<TitleBlockList> {
  if (!port) throw new EditorServiceUnavailableError(TITLE_BLOCKS)
  const res = await port.list()
  if (!res.ok) throw new Error(await readError(res))
  const list = titleBlockList.safeParse(await res.json())
  if (list.success) return list.data
  console.error('[title-blocks-client] unexpected answer', list.error.issues.slice(0, 3))
  throw new Error("this page can't read the app's answer")
}

export async function makeDefaultTitleBlockFrom(port: TitleBlocksPort, id: string): Promise<void> {
  if (!port) throw new EditorServiceUnavailableError(TITLE_BLOCKS)
  const res = await port.makeDefault({ id })
  if (!res.ok) throw new Error(await readError(res))
}
