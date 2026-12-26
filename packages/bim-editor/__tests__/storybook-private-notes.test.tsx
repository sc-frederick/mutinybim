import '@testing-library/jest-dom'
import { fireEvent, render, screen } from '@testing-library/react'
import { asElementId, asRevision, DEFAULT_SETTINGS, executeCommand, type BimElement, type Command, type ModelState } from '@permitzip/bim-kernel'
import { UnifiedStorybookBoard } from '../src/editor/hub/UnifiedStorybookBoard'

const EOR = { partyId: 'firm:mep-eor', text: 'Confirm the brace calculation before issue.' }
const GC = { partyId: 'firm:gc', text: 'Order the hanger kits early.' }
const DECISION = asElementId('det-1')

function modelWith(notes: { readonly privateNotes?: readonly { partyId: string; text: string }[]; readonly privateNote?: string }): ModelState {
  const decision: BimElement = {
    id: DECISION, kind: 'determination', version: 1, authoredRev: {}, partition: { level: 'project', zone: 'general', discipline: 'general' },
    determination: {
      subject: { kind: 'model' }, key: 'busway_height', title: 'Busway height', value: '10 ft', inputs: [], reasoning: 'Clears the containment.',
      publicNote: 'Busway at 10 ft.', decidedBy: 'A. Person', decidedAt: '2026-12-01T00:00:00Z', confidence: 'high', status: 'recorded', ...notes,
    },
  }
  return { modelId: 'notes', revision: asRevision(1), elements: { [DECISION]: decision }, connections: [], settings: DEFAULT_SETTINGS }
}

/** Opens the note editor on the decision as `readerPartyId`, runs `edit`, saves, and returns the decision as the model then holds it. */
function saveAs(readerPartyId: string | null, model: ModelState, edit: () => void) {
  let head = model
  const submit = jest.fn((command: Command) => {
    const r = executeCommand(head, command)
    if (!r.ok) return r.error.message
    head = r.model
    return null
  })
  render(
    <UnifiedStorybookBoard projectId="p" userId="u" model={model} lineageId="main" readerPartyId={readerPartyId} canEdit blockedReason="" submit={submit} onShowInModel={jest.fn()} onOpenSheet={jest.fn()} />,
  )
  fireEvent.click(screen.getByRole('button', { name: /notes/i }))
  edit()
  fireEvent.click(screen.getByRole('button', { name: 'Save Notes' }))
  const el = head.elements[DECISION]
  if (el?.kind !== 'determination') throw new Error('the decision is gone')
  return { decision: el.determination, submit }
}
const type = (label: RegExp, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } })

test.each([null, '*'])('saving the public note in the %s view keeps every private note', (reader) => {
  const { decision } = saveAs(reader, modelWith({ privateNotes: [EOR, GC] }), () => {
    fireEvent.change(screen.getByDisplayValue('Busway at 10 ft.'), { target: { value: 'Busway at 10 ft 4 in.' } })
  })
  expect(decision.publicNote).toBe('Busway at 10 ft 4 in.')
  expect(decision.privateNotes).toEqual([EOR, GC])
})

test.each([null, '*'])('the %s view says where to edit a private note instead of showing an empty box', (reader) => {
  saveAs(reader, modelWith({ privateNotes: [EOR] }), () => {
    expect(screen.queryByLabelText(/private/i)).toBeNull()
    expect(screen.getByTestId('private-note-needs-party')).toHaveTextContent('choose a firm in Privacy View')
  })
})

test('saving with nothing changed sends nothing', () => {
  const { submit } = saveAs(null, modelWith({ privateNotes: [EOR] }), () => {})
  expect(submit).not.toHaveBeenCalled()
})

test("a firm's own note can be changed, and cleared on purpose, without touching the other firm's", () => {
  const changed = saveAs(EOR.partyId, modelWith({ privateNotes: [EOR, GC] }), () => {
    expect(screen.getByLabelText(/Private/)).toHaveValue(EOR.text)
    type(/Private/, 'Brace calculation received.')
  })
  expect(changed.decision.privateNotes).toEqual([GC, expect.objectContaining({ partyId: EOR.partyId, text: 'Brace calculation received.' })])
  expect(changed.decision.publicNote).toBe('Busway at 10 ft.')
})

test('clearing a private note in its own view removes that note only', () => {
  const { decision } = saveAs(EOR.partyId, modelWith({ privateNotes: [EOR, GC] }), () => type(/Private/, ''))
  expect(decision.privateNotes).toEqual([GC])
})
