import { z } from 'zod'

/**
 * What the set dialogs and Versions read from an answer about a drawing set.
 * Only what they can't work without is required. A receipt matters most: the
 * set is already printed or issued, so a missing label must not lose it.
 */

/** Something only displayed: left out when it's missing or unreadable. */
const shown = <T extends z.ZodType>(value: T) => value.optional().catch(undefined)

/** Any answer that isn't a finished one but says why, whatever its status is called, or without one. */
const refusal = (...finished: readonly string[]) =>
  z
    .looseObject({ status: z.string().optional().refine((status) => status === undefined || !finished.includes(status)), message: z.string() })
    .transform(({ message }) => ({ status: 'refused' as const, message }))

/** A row that can't be read still counts as a page, only not as a confirmed sheet. */
const pages = z.array(
  z
    .looseObject({ number: shown(z.string()), title: shown(z.string()), page: shown(z.number()), revision: shown(z.string()) })
    .catch({}),
)

const printedSchema = z.looseObject({
  status: z.literal('printed'),
  sheets: pages,
  backgroundsMissing: z.array(z.unknown()),
  printNotes: z.array(z.unknown()).transform((notes) => notes.filter((note) => typeof note === 'string')),
  titleBlockNote: shown(z.string()),
  revision: shown(z.number()),
  downloadUrl: shown(z.string()),
  expiresInSeconds: shown(z.number()),
})
export type PrintedSet = z.infer<typeof printedSchema>

const issuedSchema = z.looseObject({
  status: z.enum(['issued', 'already_issued']),
  sheets: pages,
  message: shown(z.string()),
  revision: shown(z.number()),
  downloadUrl: shown(z.string()),
  issueId: shown(z.string()),
})
export type IssuedSetReceipt = z.infer<typeof issuedSchema>

const historySchema = z.looseObject({
  issues: z.array(
    z.looseObject({
      issueId: shown(z.string()),
      name: shown(z.string()),
      modelRevision: shown(z.number()),
      issuedAt: shown(z.string()),
      issuedByName: shown(z.string()),
      downloadUrl: shown(z.string()),
      sheets: shown(z.array(z.unknown())),
    }),
  ),
  lastPrint: shown(
    z.looseObject({
      modelRevision: shown(z.number()),
      printedAt: shown(z.string()),
      printedByName: shown(z.string()),
      downloadUrl: shown(z.string()),
    }),
  ),
})

/** A check that blocks must say why: without readable reasons the whole answer is refused, never taken as allowed. */
const codeCheckSchema = z.union([
  z.looseObject({ ok: z.literal(true), notRecorded: shown(z.number()) }),
  z.looseObject({
    ok: z.literal(false),
    words: z.string().regex(/\S/),
    blocked: z.array(
      z.looseObject({
        sheetId: shown(z.string()),
        recordId: shown(z.string()),
        sheetNumber: shown(z.string()),
        signerName: shown(z.string()),
        choices: z.array(z.unknown()),
      }),
    ),
  }),
])
export type CodeCheck = z.infer<typeof codeCheckSchema>

const readySchema = z
  .looseObject({
    check: z.looseObject({
      status: z.literal('ready'),
      message: shown(z.string()),
      revision: z.number(),
      nextRevision: z.string(),
      sheets: z.array(z.looseObject({ number: z.string(), title: z.string() })),
      /** Without a status the sheets count as changed, so the person has to confirm them. */
      comparison: z.looseObject({ status: shown(z.string()) }),
    }),
    history: historySchema.nullish(),
    codeCheck: codeCheckSchema.nullish(),
  })
  .transform(({ check, history, codeCheck }) => ({ status: 'ready' as const, check, history, codeCheck }))
export type ReadySet = z.infer<typeof readySchema>

function read<T>(schema: z.ZodType<T>, answer: unknown, doing: string): T {
  const parsed = schema.safeParse(answer)
  if (parsed.success) return parsed.data
  console.error(`[drawing-set-answers] ${doing}: unexpected answer`, parsed.error.issues.slice(0, 3))
  throw new Error(`${doing}: the server's answer couldn't be read. Reload the page and check before you try again.`)
}

export const readPrinted = (answer: unknown) => read(z.union([printedSchema, refusal('printed')]), answer, 'Printing the set')

export const readIssued = (answer: unknown) => read(z.union([issuedSchema, refusal('issued', 'already_issued')]), answer, 'Issuing the set')

/** A refused check is read on its own: its reason shows whatever else the answer holds. */
export const readStatus = (answer: unknown) =>
  read(z.union([z.looseObject({ check: refusal('ready') }).transform(({ check }) => check), readySchema]), answer, 'Checking the set')

export const readHistory = (answer: unknown) => read(historySchema, answer, 'Reading issued sets')
