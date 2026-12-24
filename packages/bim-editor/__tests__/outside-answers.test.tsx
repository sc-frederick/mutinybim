/** @jest-environment jsdom */
import { asRevision, DEFAULT_SETTINGS, executeCommand, type DrawingUnderlay, type ElementId, type ModelState, type Sheet } from '@permitzip/bim-kernel'
import type { EditorDataHost, EditorDrawingSetsPort, EditorHost, EditorUnderlaysPort } from '@permitzip/bim-editor-host'
import { MutinyThemeProvider } from '@permitzip/bim-ui'
import { fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react'
import { Component, type ComponentProps, type ComponentType, type ReactNode } from 'react'
import { toast } from 'sonner'
import { EditorHostProvider } from '../src/host'
import { createLocalEditorHost, jsonAnswer } from '../src/host/local'
import { componentContribution, RAIL_SECTION } from '../src/editor/contributions/slots'
import type { RailSectionProps } from '../src/editor/contributions/types'
import { LayoutPrefsProviderFrom } from '../src/editor/layout/LayoutPrefsProvider'
import { ModelStore } from '../src/editor/model-store'
import { AddUnderlayDialog } from '../src/editor/spaces/AddUnderlayDialog'
import { CalibrateUnderlayDialog } from '../src/editor/spaces/CalibrateUnderlayDialog'
import { drawingLineworkFrom, underlayLineworkFrom } from '../src/editor/spaces/use-underlays'
import { SurfaceRail } from '../src/editor/SurfaceRail'
import { useVersions } from '../src/editor/versions/useVersions'
import { IssueSetDialog, PrintSetDialog } from '../src/editor/views-sheets/DrawingSetDialogs'
import { TooltipProvider } from '../src/ui/tooltip'

/** What hosts, older servers and newer servers send, and what the person sees of it. */

jest.mock('pdfjs-dist', () => ({ GlobalWorkerOptions: { workerSrc: '' } }))
jest.mock('@permitzip/bim-cad', () => ({}))

const local = createLocalEditorHost({ authorityUrl: 'ws://127.0.0.1:3095/sync' })
const hostWith = (data: Partial<EditorDataHost>, shell: Partial<EditorHost['shell']> = {}): EditorHost => ({ ...local, data: { ...local.data, ...data }, shell: { ...local.shell, ...shell } })
function show(host: EditorHost, screenUnderTest: ReactNode) {
  return render(<MutinyThemeProvider><EditorHostProvider host={host}><TooltipProvider>{screenUnderTest}</TooltipProvider></EditorHostProvider></MutinyThemeProvider>)
}
const text = (testId: string) => screen.getByTestId(testId).textContent
const emptyModel: ModelState = { modelId: 'outside', revision: asRevision(4), elements: {}, connections: [], settings: DEFAULT_SETTINGS }

beforeEach(() => {
  jest.spyOn(console, 'error').mockImplementation(() => undefined)
})
afterEach(() => {
  jest.restoreAllMocks()
})

describe('drawings to trace over', () => {
  const underlays = (port: Partial<EditorUnderlaysPort>): EditorUnderlaysPort => ({
    candidates: async () => jsonAnswer({ files: [] }),
    pageInfo: async () => jsonAnswer({}),
    linework: async () => jsonAnswer({ segments: [] }),
    ...port,
  })
  const pdf = { fileId: 'a', name: 'A-101.pdf', format: 'pdf', unsupportedReason: null }

  /** The picker on its project tab, listing `files`. Each test has its own project, so no page is read from the cache. */
  async function picker(projectId: string, files: readonly unknown[], pageInfo: unknown) {
    const made = executeCommand(emptyModel, { type: 'create_level', levelId: 'L1', name: 'Level 1', elevationMm: 0 })
    if (!made.ok) throw new Error(made.error.message)
    const submit = jest.fn(() => null)
    const port = underlays({ candidates: async () => jsonAnswer({ files }), pageInfo: async () => jsonAnswer(pageInfo) })
    show(hostWith({ underlays: port }), <AddUnderlayDialog open onOpenChange={() => undefined} projectId={projectId} model={made.model} levelId={'L1' as ElementId} levelName="Level 1" submit={submit} onPlaced={() => undefined} />)
    return { rows: await screen.findAllByTestId('add-underlay-file'), submit }
  }

  it('shows a row without its details as unavailable, and still places the others', async () => {
    const { rows, submit } = await picker('odd-row', [{}, { fileId: 'b', name: 'scan.png', format: 'image' }], { width: 100, height: 200, imageUrl: '/p' })
    const [odd, scan] = rows
    if (!odd || !scan) throw new Error('Two rows expected')
    expect(odd.textContent).toBe('Unnamed drawingThe project didn’t say enough about this drawing to place it.')
    expect(odd).toHaveAttribute('aria-disabled', 'true')
    fireEvent.click(odd)
    expect(screen.queryByText('Picked')).toBeNull()
    fireEvent.click(scan)
    fireEvent.click(screen.getByTestId('add-underlay-place'))
    // The page answer named no format, so the picked file's is used.
    await waitFor(() => expect(submit).toHaveBeenCalledWith(expect.objectContaining({ source: { format: 'image', provider: 'polygnotos.workspace', ref: 'b', name: 'scan.png' } }), 'Add underlay'))
  })

  it('places the requested PDF page when the answer has neither a page nor a page count', async () => {
    const { rows, submit } = await picker('no-count', [pdf], { width: 612, height: 792, imageUrl: '/p' })
    rows.forEach((row) => fireEvent.click(row))
    await screen.findByText('This PDF’s page count isn’t known.')
    fireEvent.change(screen.getByTestId('add-underlay-page'), { target: { value: '0' } })
    expect(screen.getByTestId('add-underlay-place')).toBeDisabled()
    fireEvent.change(screen.getByTestId('add-underlay-page'), { target: { value: '3' } })
    fireEvent.click(screen.getByTestId('add-underlay-place'))
    await waitFor(() => expect(submit).toHaveBeenCalledWith(expect.objectContaining({ source: expect.objectContaining({ format: 'pdf', page: 3 }) }), 'Add underlay'))
  })

  const placed: DrawingUnderlay = {
    kind: 'drawing_underlay', id: 'u' as ElementId, levelId: 'L1' as ElementId, version: 1, authoredRev: {},
    source: { format: 'image', provider: 'workspace', ref: 'f', name: 'scan.png' },
  }
  const calibrate = (projectId: string, page: unknown) =>
    show(hostWith({ underlays: underlays({ pageInfo: async () => jsonAnswer(page) }) }), <CalibrateUnderlayDialog open onOpenChange={() => undefined} projectId={projectId} underlay={placed} modelAt={{ x: 0, y: 0 }} submit={() => null} />)

  it('draws a page that comes without its file id and name', async () => {
    calibrate('no-id', { width: 100, height: 200, imageUrl: '/p', format: 'image', page: 1, pageCount: 1 })
    expect(await screen.findByTestId('calibrate-page')).toHaveAttribute('src', '/p')
  })

  it('says so when a page has no picture', async () => {
    calibrate('no-picture', { format: 'image' })
    expect(await screen.findByText('The drawing page couldn’t be read. Reload the page and try again.')).toBeInTheDocument()
  })

  it('snaps to linework without needing the page picture', async () => {
    const segments = [[0, 0, 10, 0], [10, 0, 10, 10]]
    const port = underlays({ pageInfo: async () => jsonAnswer({ lineworkUrl: '/lines' }), linework: async () => jsonAnswer({ segments }) })
    await expect(drawingLineworkFrom(port, 'lines-only', placed)).resolves.toEqual(segments)
    await expect(underlayLineworkFrom(underlays({ linework: async () => jsonAnswer({}) }), '/empty')).rejects.toThrow('The drawing linework couldn’t be read')
  })
})

describe('printing and issuing', () => {
  const sheet = (id: string, number: string, title: string): Sheet => ({ kind: 'sheet', id: id as ElementId, number, title, version: 1, authoredRev: {}, viewIds: [] })
  const plan = sheet('s1', 'A-101', 'Ground floor')
  const model: ModelState = { ...emptyModel, elements: { [plan.id]: plan } }
  const base = { projectId: 'p', modelId: model.modelId, model, onCancel: () => undefined, save: { pending: 0, waitForSaved: async () => true } }
  const page = { number: plan.number, title: plan.title, page: 1 }
  const check = { status: 'ready', revision: 4, comparison: { status: 'matches_print' }, sheets: [page], nextRevision: '1' }
  const ready = { check, history: { issues: [] } }
  const setsHost = (answers: { status?: unknown; print?: unknown; issue?: unknown }, shell?: Partial<EditorHost['shell']>) => {
    const say = (body: unknown = { status: 'refused', message: 'Unexpected request' }) => async () => jsonAnswer(body)
    const drawingSets: EditorDrawingSetsPort = { status: say(answers.status), print: say(answers.print), issue: say(answers.issue) }
    return hostWith({ drawingSets }, shell)
  }
  function print(answer: unknown) {
    show(setsHost({ print: answer }), <PrintSetDialog {...base} />)
    fireEvent.click(screen.getByTestId('print-set-confirm'))
  }
  const openIssue = (answers: Parameters<typeof setsHost>[0], shell?: Partial<EditorHost['shell']>) =>
    show(setsHost(answers, shell), <IssueSetDialog {...base} canIssue blockedReason="" onPrintAgain={() => undefined} />)
  async function issue(answer: unknown, shell?: Partial<EditorHost['shell']>) {
    openIssue({ status: ready, issue: answer }, shell)
    await screen.findByTestId('issue-print-check')
    fireEvent.click(screen.getByTestId('issue-set-confirm'))
  }
  const neverPrinted = /undefined|NaN|null/

  const printed = { status: 'printed', sheets: [page], printNotes: [], backgroundsMissing: [] }
  it.each([
    ['without a revision or an expiry', { ...printed, downloadUrl: '/p' }],
    ['with unreadable labels', { ...printed, downloadUrl: '/p', revision: '5', expiresInSeconds: null, titleBlockNote: null, printNotes: [null], sheets: [{ number: 'A-101' }] }],
  ])('keeps a print receipt %s', async (_, answer) => {
    const said = jest.spyOn(toast, 'success')
    print(answer)
    expect(await screen.findByTestId('print-set-download')).toHaveAttribute('href', '/p')
    expect(text('drawing-set-receipt')).toContain('1 confirmed page.')
    expect(screen.queryByTestId('drawing-set-output-not-confirmed')).toBeNull()
    expect(text('print-set-dialog')).not.toMatch(neverPrinted)
    expect(said).toHaveBeenCalledWith('Printed 1 sheet.')
  })

  it.each([[{}], ['A-101'], [null]])('keeps a print receipt whose page is %j, and names the sheet it can’t confirm', async (row) => {
    print({ ...printed, sheets: [row] })
    expect(await screen.findByTestId('drawing-set-output-not-confirmed')).toHaveTextContent('A-101 did not appear')
    expect(screen.queryByTestId('print-set-download')).toBeNull()
    expect(text('print-set-dialog')).not.toMatch(neverPrinted)
  })

  it.each(['issued', 'already_issued'])('keeps an %s receipt without a message', async (status) => {
    const said = jest.spyOn(toast, 'success')
    await issue({ status, sheets: [], downloadUrl: '/p', issueId: 'a', revision: 4 })
    expect(await screen.findByTestId('issue-set-download')).toHaveAttribute('href', '/p')
    expect(text('drawing-set-receipt')).toContain('0 confirmed pages from saved model Rev 4.')
    expect(said).toHaveBeenCalledWith('The set is issued.')
  })

  it('keeps an issue receipt with nothing but its pages', async () => {
    const IssuedSheetLinks = jest.fn(() => null)
    await issue({ status: 'issued', sheets: [page] }, { IssuedSheetLinks })
    expect(await screen.findByTestId('issue-set-result')).toHaveTextContent('1 confirmed page.')
    expect(screen.queryByTestId('issue-set-download')).toBeNull()
    expect(text('issue-set-dialog')).not.toMatch(neverPrinted)
    expect(IssuedSheetLinks).not.toHaveBeenCalled()
  })

  it.each(['refused', 'not_saved', 'needs_print', 'conflict', undefined])('shows why an issue is refused with status %s', async (status) => {
    await issue({ status, message: 'Reopen' })
    expect(await screen.findByText('Reopen')).toBeInTheDocument()
    expect(screen.queryByTestId('issue-set-result')).toBeNull()
  })

  it('shows why a print or a check was refused, whatever the status is called and whatever else is missing', async () => {
    print({ status: 'busy', message: 'Two prints are running.' })
    expect(await screen.findByRole('alert')).toHaveTextContent('Two prints are running.')
    openIssue({ status: { check: { status: 'held', message: 'A-101 is held.' }, codeCheck: {} } })
    expect(await screen.findByText('A-101 is held.')).toBeInTheDocument()
  })

  it('asks the person to check before trying again when a finished issue can’t be read', async () => {
    await issue({ status: 'issued', message: 'Filed.' })
    expect(await screen.findByText("Issuing the set: the server's answer couldn't be read. Reload the page and check before you try again.")).toBeInTheDocument()
  })

  it.each([
    ['no message', ready],
    ['no history', { check }],
    ['a null code check', { ...ready, codeCheck: null }],
    ['a code check that only passes', { ...ready, codeCheck: { ok: true } }],
  ])('can issue on a check with %s', async (_, status) => {
    openIssue({ status })
    await screen.findByTestId('issue-print-check')
    expect(screen.getByTestId('issue-set-confirm')).toBeEnabled()
  })

  it('has the person confirm the sheets when the check doesn’t say whether they changed', async () => {
    openIssue({ status: { ...ready, check: { ...check, comparison: {} } } })
    expect(await screen.findByTestId('issue-print-check')).toHaveTextContent('Changed since the last print')
    expect(screen.getByTestId('issue-set-confirm')).toBeDisabled()
  })

  it.each([
    [{ ok: false }],
    [{ ok: false, words: ' ', blocked: [] }],
    [{ ok: false, words: 'Issue blocked', blocked: [{}] }],
    [{}],
  ])('never issues on a blocked check without readable reasons: %j', async (codeCheck) => {
    openIssue({ status: { ...ready, codeCheck } })
    expect(await screen.findByRole('alert')).toHaveTextContent("Checking the set: the server's answer couldn't be read.")
    expect(screen.getByTestId('issue-set-confirm')).toBeDisabled()
  })

  it('shows the reasons of a blocked check', async () => {
    openIssue({ status: { ...ready, codeCheck: { ok: false, words: 'Issue blocked: 1 approval', blocked: [{ sheetNumber: 'A-101', signerName: 'Ada', choices: ['recheck'] }] } } })
    expect(await screen.findByTestId('issue-blocked')).toHaveTextContent('Issue blocked: 1 approvalA-101 · Ada: only they can re-check')
    expect(screen.getByTestId('issue-set-confirm')).toBeDisabled()
  })

  const issues = [{ issueId: 'a', name: 'Permit', modelRevision: 3, issuedAt: '', downloadUrl: '/a', sheets: [page] }, {}]

  it('lists every earlier issue when one is missing its details', async () => {
    openIssue({ status: { check, history: { issues, lastPrint: {} } } }, { IssuedSheetLinks: () => null })
    const rows = within(await screen.findByTestId('issue-history')).getAllByRole('listitem')
    expect(rows.map((row) => row.textContent)).toEqual(['Permit, Rev 3 (1 sheet)Verify pages', 'Unnamed issue'])
    expect(text('issue-set-dialog')).not.toMatch(neverPrinted)
  })

  it('lists the issued sets in Versions and says how many it had to leave out', async () => {
    const channel: Parameters<typeof useVersions>[0]['channel'] = { request: async () => ({ type: 'versions', requestId: 'r', head: 5, versions: [] }), branchesAvailable: () => true, branch: () => null }
    const host = setsHost({ status: { check, history: { issues } } })
    const { result } = renderHook(() => useVersions({ channel, connected: true, projectId: 'p', modelId: 'm' }), { wrapper: ({ children }) => <EditorHostProvider host={host}>{children}</EditorHostProvider> })
    await waitFor(() => expect(result.current.state).toMatchObject({
      status: 'ready',
      entries: [{ kind: 'now' }, { kind: 'issued', key: 'issued:a', label: 'Permit' }],
      issuedError: '1 issued set isn’t listed: the project didn’t say which version it is from.',
    }))
  })
})

it('takes a class component from a host’s loader', async () => {
  class HostSection extends Component<RailSectionProps> {
    override render() { return null }
  }
  const load = async (): Promise<ComponentType<RailSectionProps>> => HostSection
  const contribution = componentContribution({ id: 'host', addon: 'host', label: 'Host section', slot: RAIL_SECTION, load })
  await expect(contribution.load()).resolves.toBe(HostSection)
})

describe('the counts beside Project hub sections', () => {
  const nothing = () => undefined
  const railProps: ComponentProps<typeof SurfaceRail> = {
    store: new ModelStore(), projectId: 'p', userId: 'u', loadError: null, canEdit: true, blockedReason: '',
    open: { kind: 'hub', section: 'storybook' }, onOpen: nothing, onRequest: nothing,
    spaces: null, addonRail: null, notPlaced: null, parts: null, route: null,
    level: 'all', onLevel: nothing, referenceLevels: [], openView: null, showDrawing: false,
    displayContext: {}, onGroupVisibility: () => null, freeDisplay: {}, onFreeDisplay: nothing, onEditFilters: nothing,
    references: [], unplaced: new Map(), linkOpen: false, onLinkOpenChange: nothing, onViewChange: nothing, onCanEditChange: nothing, fixtureReferences: [],
    linkedDisplay: {
      targetLabel: 'this view', surface: '3d', entry: () => { throw new Error('No linked models here') },
      setPreset: nothing, setTransparency: nothing, setVisible: nothing, setCategory: nothing, setPen: nothing, setElementsHidden: nothing,
    },
  }

  it('count every row, even one the lists could not show, and show nothing for a refusal', async () => {
    const local = createLocalEditorHost({ authorityUrl: 'ws://127.0.0.1:3095/sync' })
    const { changeOrders, costSource } = local.data
    if (!changeOrders || !costSource) throw new Error('The local host has both lists')
    const host = {
      ...local,
      data: {
        ...local.data,
        changeOrders: { ...changeOrders, list: async () => jsonAnswer({ orders: [{ id: 'one' }, null, {}] }) },
        costSource: { ...costSource, list: async () => jsonAnswer({ error: 'No access' }, 403) },
      },
    }
    render(<EditorHostProvider host={host}><LayoutPrefsProviderFrom port={host.data.layoutPrefs}><SurfaceRail {...railProps} /></LayoutPrefsProviderFrom></EditorHostProvider>)
    await waitFor(() => expect(screen.getByTestId('rail-hub-change-orders').textContent).toBe('Change Orders3'))
    expect(screen.getByTestId('rail-hub-pricing').textContent).toBe('5D Pricing & Bids')
  })
})
