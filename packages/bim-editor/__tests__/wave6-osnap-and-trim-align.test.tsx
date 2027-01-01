/**
 * @jest-environment jsdom
 *
 * Wave 6 (#1056) editor tests:
 * - Spatial O(local_cells) 2D OSNAP classification (`endpoint`, `midpoint`, `intersection`, `perpendicular`, `tap`, `center`)
 * - O(k) `runPreviewOnPaper` `changedIds` fast path
 * - `TR` / `AL` two-key chord recognition + 2-click `TrimExtendSession` / `AlignSession` kernel command generation
 * - `modify-tab.ts` enablement & shortcuts (`TR`, `AL`) on model elements
 * - `OsnapMarker` CAD SVG glyphs + `ModelDrawingLayer` rAF-coalesced routing hover, hint deduplication, and 2-click Trim/Align
 */
import '@testing-library/jest-dom'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import {
  asElementId,
  asRevision,
  buildViewPickIndex,
  buildViewScene,
  commandSchema,
  DEFAULT_SETTINGS,
  executeCommand,
  modelToPaperPoint,
  viewOnPaper,
  withUpgradePolicy,
  type Command,
  type ModelState,
  type RunSegment,
  type Vec2,
  type ViewElement,
  type ViewOnPaper,
} from '@permitzip/bim-kernel'
import { twoLevels } from '../../bim-kernel/__tests__/a13a-fixtures'
import { TYPES } from '../../bim-kernel/__tests__/fixtures/electrical-building'
import { EditorHostProvider } from '../src/host'
import { createLocalEditorHost } from '../src/host/local'
import type { BuildingModelRibbonContext } from '../src/editor/building-model-ribbon'
import { modifyGroups } from '../src/editor/ribbon/modify-tab'
import { KEYBOARD_SHORTCUT_REFERENCE, TOOL_SHORTCUTS } from '../src/editor/ribbon/tool-shortcuts'
import { AlignChord, AlignSession, TrimExtendChord, TrimExtendSession, useTrimAlignChords } from '../src/editor/trim-align-chord'
import type { ModelEditBridge } from '../src/editor/view-input/bridge'
import { ModelDrawingLayer, OsnapMarker } from '../src/editor/view-input/ModelDrawingLayer'
import { openEndNear, runPreviewOnPaper, snapOnPaper } from '../src/editor/view-input/run-drag'
import { ViewsSheetsPanel } from '../src/editor/views-sheets/ViewsSheetsPanel'
import { EMPTY_SNAPSHOT, selectModelForZones } from '../src/editor/model-store'
import { WorkflowHost as ArchitectureWorkflow } from '../src/editor/architecture/workflow-host'
import type { ArchitectureRibbon } from '../src/editor/architecture/architecture-tab'
import { SpacesPlanLayer } from '../src/editor/spaces/SpacesPlanLayer'
import { CeilingPlanLayer } from '../src/editor/ceilings/CeilingPlanLayer'
import { CeilingToolBar } from '../src/editor/ceilings/CeilingToolBar'
import { DEFAULT_ROUTE, RoutePanel } from '../src/editor/RoutePanel'
import { DEFAULT_CEILING_SETTINGS, parseCeilingSettings } from '../src/editor/ceilings/ceiling-tool'
import { TooltipProvider } from '../src/ui/tooltip'
import { DrawingCanvas } from '../src/editor/views-sheets/DrawingCanvas'
import { SavedValueInput } from '../src/editor/SavedValueInput'
import { RoomProperties } from '../src/editor/RoomProperties'

function run(model: ModelState, ...cmds: Array<Record<string, unknown> & { type: string }>): ModelState {
  let cur = model
  for (const raw of cmds) {
    const res = withUpgradePolicy(
      () => true,
      () => executeCommand(cur, commandSchema.parse(raw)),
    )
    if (!res.ok) throw new Error(`${raw.type} failed: ${res.error.message}`)
    cur = { ...res.model, revision: asRevision(cur.revision + 1) }
  }
  return cur
}

function buildPipePlanModel(planName = 'Level 1 Plan'): { model: ModelState; view: ViewElement; vop: ViewOnPaper } {
  let m: ModelState = { modelId: 'wave6-osnap', revision: asRevision(0), elements: {}, connections: [], settings: DEFAULT_SETTINGS }
  m = run(
    m,
    { type: 'create_level', levelId: 'L1', name: 'Level 1', elevationMm: 0 },
    {
      type: 'route_run',
      idPrefix: 'p1',
      levelId: 'L1',
      domain: 'pipe',
      size: { shape: 'pipe', nominalMm: 50, material: 'copper' },
      system: { id: 'dcw-1', kind: 'domestic_cold_water', name: 'Cold Water' },
      elevationMm: 2700,
      points: [
        { x: 0, y: 0 },
        { x: 6000, y: 0 },
      ],
    },
    {
      type: 'route_run',
      idPrefix: 'p2',
      levelId: 'L1',
      domain: 'pipe',
      size: { shape: 'pipe', nominalMm: 50, material: 'copper' },
      system: { id: 'dcw-1', kind: 'domestic_cold_water', name: 'Cold Water' },
      elevationMm: 2700,
      points: [
        { x: 7000, y: 1000 },
        { x: 7000, y: 5000 },
      ],
    },
    {
      type: 'create_view',
      viewId: 'v-plan',
      name: planName,
      viewType: 'floor_plan',
      props: { level: 'L1', scale: 48 },
    },
  )
  const view = m.elements['v-plan'] as ViewElement
  const drawn = buildViewScene(m, 'v-plan')
  const vop = viewOnPaper(m, view, drawn.frame!)
  return { model: m, view, vop }
}

function makeBridge(overrides: Partial<ModelEditBridge> = {}): ModelEditBridge {
  return {
    canEdit: true,
    blockedReason: '',
    tool: 'select',
    selectedIds: [],
    hover: jest.fn(() => null),
    highlighted: () => null,
    tab: () => null,
    select: jest.fn(),
    selectBox: () => '',
    moveBy: () => null,
    submit: jest.fn(() => null),
    runDrag: {
      begin: () => null,
      preview: () => null,
      previewModel: () => null,
      previewChangedIds: () => null,
      end: () => null,
      toLength: () => null,
    },
    tools: {
      previewSplit: () => '',
      split: () => '',
      previewRoute: jest.fn(() => 'Click next point'),
      clickRoute: jest.fn(() => 'Added point'),
      finishRoute: () => null,
      cancelRoute: () => false,
      routeLastPoint: () => null,
      routePreviewModel: () => null,
      routePreviewChangedIds: () => null,
      routeTicks: () => [],
    },
    hint: jest.fn(),
    stopTool: jest.fn(),
    ...overrides,
  }
}

beforeAll(() => {
  // jsdom omits PointerEvent, causing fireEvent.pointer* to drop button/pointerId.
  if (typeof globalThis.PointerEvent === 'undefined') {
    ;(globalThis as unknown as { PointerEvent: typeof MouseEvent }).PointerEvent = MouseEvent
  }
  if (typeof Element !== 'undefined' && !Element.prototype.setPointerCapture) {
    Element.prototype.setPointerCapture = function () {}
  }
})

describe('Spatial O(1) 2D OSNAP classification & O(k) runPreviewOnPaper', () => {
  it('classifies endpoint, midpoint, perpendicular (with trackingFrom), and tap snaps using spatial indices', () => {
    const { model, view, vop } = buildPipePlanModel()
    const index = buildViewPickIndex(model, view)
    const tol = 250

    // 1. Endpoint via openEndNear & snapOnPaper
    const startPaper = modelToPaperPoint(vop, { x: 40, y: 20, z: 2700 })
    const open = openEndNear(model, vop, startPaper, tol, index)
    expect(open).not.toBeNull()
    expect(open?.elementId).toBe('p1-s1')
    expect(open?.port).toBe('start')

    const endSnap = snapOnPaper(model, vop, startPaper, tol, new Set(), { index })
    expect(endSnap?.kind).toBe('endpoint')
    expect(endSnap?.modelPoint.x).toBeCloseTo(0, 1)
    expect(endSnap?.modelPoint.y).toBeCloseTo(0, 1)
    expect(endSnap?.paperPoint).toEqual(endSnap?.paper)

    // 2. Midpoint at (3000, 0)
    const midPaper = modelToPaperPoint(vop, { x: 3020, y: 30, z: 2700 })
    const midSnap = snapOnPaper(model, vop, midPaper, tol, new Set(), { index })
    expect(midSnap?.kind).toBe('midpoint')
    expect(midSnap?.modelPoint.x).toBeCloseTo(3000, 1)
    expect(midSnap?.modelPoint.y).toBeCloseTo(0, 1)

    // 3. Perpendicular drop from (1800, 2000) onto horizontal pipe p1-s1 at (1800, 0)
    const perpCursor = modelToPaperPoint(vop, { x: 1825, y: 35, z: 2700 })
    const perpSnap = snapOnPaper(model, vop, perpCursor, tol, new Set(), {
      index,
      fromPoint: { x: 1800, y: 2000, z: 2700 },
    })
    expect(perpSnap?.kind).toBe('perpendicular')
    expect(perpSnap?.modelPoint.x).toBeCloseTo(1800, 1)
    expect(perpSnap?.modelPoint.y).toBeCloseTo(0, 1)
    expect(perpSnap?.trackingFrom).toBeDefined()

    // 4. Side tap along p1-s1 away from endpoints/midpoint/perpendicular
    const tapCursor = modelToPaperPoint(vop, { x: 1500, y: 30, z: 2700 })
    const tapSnap = snapOnPaper(model, vop, tapCursor, tol, new Set(), { index })
    expect(tapSnap?.kind).toBe('tap')
    expect(tapSnap?.modelPoint.x).toBeCloseTo(1500, 1)
    expect(tapSnap?.modelPoint.y).toBeCloseTo(0, 1)
  })

  it('runPreviewOnPaper uses the O(k) changedIds fast path without enumerating unrelated elements', () => {
    const { model, vop } = buildPipePlanModel()
    const orig = model.elements['p1-s1'] as RunSegment
    const moved: RunSegment = { ...orig, end: { ...orig.end, x: 6500 } }
    let ownKeysCalls = 0
    const proxyElements = new Proxy(
      { ...model.elements, 'p1-s1': moved },
      {
        ownKeys(target) {
          ownKeysCalls += 1
          return Reflect.ownKeys(target)
        },
      },
    )
    const after: ModelState = { ...model, elements: proxyElements }

    const strokes = runPreviewOnPaper(model, after, vop, 100, ['p1-s1'])
    expect(strokes).toHaveLength(1)
    expect(strokes[0]?.id).toBe('p1-s1')
    expect(ownKeysCalls).toBe(0)
  })
})

describe('TR & AL two-key chords and 2-click command state machines', () => {
  it('recognizes TR and AL chords within CHORD_MS and rejects broken or timed-out sequences', () => {
    const tr = new TrimExtendChord()
    expect(tr.press('t', 100)).toBe(false)
    expect(tr.press('r', 500)).toBe(true)
    // Timeout (> 1200ms) fails
    expect(tr.press('t', 1000)).toBe(false)
    expect(tr.press('r', 2500)).toBe(false)
    // Intervening key breaks chord
    expect(tr.press('t', 3000)).toBe(false)
    expect(tr.press('x', 3100)).toBe(false)
    expect(tr.press('r', 3200)).toBe(false)

    const al = new AlignChord()
    expect(al.press('A', 100)).toBe(false)
    expect(al.press('L', 400)).toBe(true)
    expect(al.press('a', 1000)).toBe(false)
    expect(al.press('l', 2500)).toBe(false)
  })

  it('useTrimAlignChords fires callbacks on TR and AL and ignores inputs and modifier keys', () => {
    const onTrimExtend = jest.fn()
    const onAlign = jest.fn()
    function Harness() {
      useTrimAlignChords({ active: true, onTrimExtend, onAlign })
      return <input data-testid="chord-input" />
    }
    render(<Harness />)

    // Ignored inside an input
    const input = screen.getByTestId('chord-input')
    fireEvent.keyDown(input, { key: 't' })
    fireEvent.keyDown(input, { key: 'r' })
    expect(onTrimExtend).not.toHaveBeenCalled()

    // Ignored with Ctrl modifier
    fireEvent.keyDown(window, { key: 'a', ctrlKey: true })
    fireEvent.keyDown(window, { key: 'l' })
    expect(onAlign).not.toHaveBeenCalled()

    // Fires on plain TR and AL
    fireEvent.keyDown(window, { key: 't' })
    fireEvent.keyDown(window, { key: 'r' })
    expect(onTrimExtend).toHaveBeenCalledTimes(1)

    fireEvent.keyDown(window, { key: 'a' })
    fireEvent.keyDown(window, { key: 'l' })
    expect(onAlign).toHaveBeenCalledTimes(1)
  })

  it('TrimExtendSession and AlignSession emit exact kernel commands on 2 clicks', () => {
    const { model } = buildPipePlanModel()

    const trimCorner = new TrimExtendSession('corner')
    const s1 = trimCorner.pick('p1-s1', model)
    expect(s1.status).toBe('need_second')
    const s2 = trimCorner.pick('p2-s1', model)
    expect(s2.status).toBe('ready')
    if (s2.status === 'ready') {
      expect(s2.command).toEqual({
        type: 'trim_extend_runs',
        mode: 'corner',
        primaryId: 'p1-s1',
        targetIds: ['p2-s1'],
      })
    }

    const trimSingle = new TrimExtendSession('single')
    expect(trimSingle.pick('p1-s1', model).status).toBe('need_second')
    const ts2 = trimSingle.pick('p2-s1', model)
    expect(ts2.status).toBe('ready')
    if (ts2.status === 'ready') {
      expect(ts2.command).toEqual({
        type: 'trim_extend_runs',
        mode: 'single',
        primaryId: 'p1-s1',
        targetIds: ['p2-s1'],
      })
    }

    const align = new AlignSession('center')
    expect(align.pick('p1-s1', model).status).toBe('need_target')
    const a2 = align.pick('p2-s1', model)
    expect(a2.status).toBe('ready')
    if (a2.status === 'ready') {
      expect(a2.command).toEqual({
        type: 'align_elements',
        referenceId: 'p1-s1',
        elementIds: ['p2-s1'],
        axis: 'center',
      })
    }
  })

  it('Align takes a level as the reference only when it lines up heights', () => {
    const { model } = buildPipePlanModel()
    const level = Object.values(model.elements).find((el) => el.kind === 'level')!
    const plan = new AlignSession()
    expect(plan.pick(level.id, model)).toEqual({ status: 'refused', reason: expect.stringContaining('is a level, so it only sets a height. Click a run, wall') })
    expect(plan.step).toBe(1)
    expect(new AlignSession('elevation').pick(level.id, model).status).toBe('need_target')
  })
})

describe('modify-tab.ts & tool-shortcuts.ts enablement for model elements', () => {
  it('enables Trim/Extend (corner & single) and Align on model elements with TR and AL shortcuts', () => {
    const chooseTool = jest.fn()
    const ctx = {
      tool: 'select',
      chooseTool,
      editBlocked: null,
      drawingOpen: null,
      liveViewOnDrawing: false,
      selection: null,
      moveSelected: jest.fn(),
      rotateSelected: jest.fn(),
      splitSelected: jest.fn(),
      deleteSelected: jest.fn(),
      setDrawingTool: jest.fn(),
    } as unknown as BuildingModelRibbonContext

    const groups = modifyGroups(ctx, null)
    const geometry = groups.find((g) => g.id === 'geometry')
    const trimCmd = geometry?.commands.find((c) => c.id === 'draft-trim-extend')
    expect(trimCmd).toBeDefined()
    expect(trimCmd?.disabledReason).toBeNull()
    expect(trimCmd?.shortcut).toBe('TR')

    const singleChild = trimCmd?.children?.find((c) => c.id === 'draft-trim_extend_single')
    expect(singleChild?.disabledReason).toBeNull()

    trimCmd?.run?.()
    expect(chooseTool).toHaveBeenCalledWith('trim_extend_corner')

    singleChild?.run?.()
    expect(chooseTool).toHaveBeenCalledWith('trim_extend_single')

    const modify = groups.find((g) => g.id === 'modify')
    const more = modify?.commands.find((c) => c.id === 'draft-modify-more')
    const alignCmd = more?.children?.find((c) => c.id === 'draft-align')
    expect(alignCmd).toBeDefined()
    expect(alignCmd?.disabledReason).toBeNull()
    expect(alignCmd?.shortcut).toBe('AL')

    alignCmd?.run?.()
    expect(chooseTool).toHaveBeenCalledWith('align')

    expect(TOOL_SHORTCUTS.trim_extend_corner).toBe('TR')
    expect(TOOL_SHORTCUTS.align).toBe('AL')
    expect(KEYBOARD_SHORTCUT_REFERENCE.some((e) => e.id === 'trim_extend_corner' && e.shortcut === 'TR')).toBe(true)
    expect(KEYBOARD_SHORTCUT_REFERENCE.some((e) => e.id === 'align' && e.shortcut === 'AL')).toBe(true)
  })
})

it.each(['space', 'ceiling'])('leaves the unfinished %s outline alone while renaming a view', (tool) => {
  const { model, vop } = buildPipePlanModel()
  const submit = jest.fn(() => null)
  const onCancel = jest.fn()
  const props = { model, view: vop, paperPerPixel: 0.5, submit, hint: jest.fn(), onCancel,
    paperOf: (e: React.PointerEvent<SVGElement>) => ({ x: e.clientX, y: e.clientY }) }
  render(
    <EditorHostProvider host={createLocalEditorHost({ authorityUrl: 'ws://127.0.0.1:3095/sync' })}>
      <input data-inline-edit aria-label="Rename view" />
      <svg>{tool === 'space'
        ? <SpacesPlanLayer {...props} projectId="local" mode={{ kind: 'new', shape: 'polygon' }} onDrawn={jest.fn()} />
        : <CeilingPlanLayer {...props} settings={DEFAULT_CEILING_SETTINGS} parsed={parseCeilingSettings(DEFAULT_CEILING_SETTINGS)} onResult={jest.fn()} />}
      </svg>
    </EditorHostProvider>,
  )
  const hit = screen.getByTestId(tool === 'space' ? 'draw-space-hit' : 'ceiling-hit')
  for (const [clientX, clientY] of [[20, 20], [80, 20], [80, 70]]) fireEvent.pointerDown(hit, { button: 0, clientX, clientY })
  for (const key of ['Backspace', 'Enter', 'Escape']) fireEvent.keyDown(screen.getByRole('textbox'), { key })
  fireEvent.keyDown(document.body, { key: 'Enter', repeat: true })
  expect(onCancel).not.toHaveBeenCalled()
  expect(submit).not.toHaveBeenCalled()
  fireEvent.keyDown(window, { key: 'Enter' })
  expect(submit).toHaveBeenCalledTimes(1)
})

it.each([['place', 'input'], ['space', 'input'], ['space', 'room'], ['place', 'select'], ['space', 'select'], ['select', 'select']])('Escape during %s with a %s field on a printed plan never submits a property edit', (tool, control) => {
  const { model, view } = buildPipePlanModel()
  const onCancel = jest.fn()
  const save = jest.fn()
  global.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} }
  render(
    <EditorHostProvider host={createLocalEditorHost({ authorityUrl: 'ws://127.0.0.1:3095/sync' })}>
      <TooltipProvider>
        {control === 'input' && <SavedValueInput aria-label="Space number" value="8" onSave={save} />}
        {control === 'room' && <RoomProperties model={model} canEdit blockedReason="" submit={save} room={{
          id: asElementId('rm'), kind: 'room', version: 1, authoredRev: {}, name: 'Office', number: '101',
          partition: { level: 'Level 1', zone: 'Z1', discipline: 'architecture' }, areaSqM: 12,
          outline: [{ x: 0, y: 0 }, { x: 4000, y: 0 }, { x: 4000, y: 3000 }, { x: 0, y: 3000 }],
        }} />}
        {control === 'select' && <select aria-label="Tool setting"><option>Datum</option></select>}
        <DrawingCanvas target={{ kind: 'detail', viewId: view.id }} model={model}
          modelEdit={tool === 'select' ? makeBridge({ selectedIds: ['v-plan'], select: onCancel }) : makeBridge()}
          sheetTitle={{ projectName: 'Tools', projectNumber: '1', firmName: 'Test' }}
          canEdit blockedReason="" submit={jest.fn()} onOpenView={jest.fn()} tool="select"
          placing={tool === 'place' ? { kind: 'new', typeId: 'light', definition: TYPES.receptacle, inModel: false, heightMm: 1200, rotationDeg: 0 } : null}
          onPlacingCancel={onCancel}
          spaces={tool === 'space' ? { projectId: 'local', mode: { kind: 'new', shape: 'polygon' }, onDrawn: jest.fn(), onCancel } : null} />
      </TooltipProvider>
    </EditorHostProvider>,
  )
  const field = screen.getByLabelText(control === 'input' ? 'Space number' : control === 'room' ? 'Room name' : 'Tool setting')
  field.focus()
  if (control === 'input') fireEvent.change(field, { target: { value: '12' } })
  if (control === 'room') fireEvent.change(field, { target: { value: 'Studio' } })
  // Checklist closes on a window keydown, losing a draft reply.
  const paneKey = jest.fn()
  window.addEventListener('keydown', paneKey)
  try {
    fireEvent.keyDown(field, { key: 'Escape' })
  } finally {
    window.removeEventListener('keydown', paneKey)
  }
  expect(save).not.toHaveBeenCalled()
  if (tool !== 'select') expect(paneKey).not.toHaveBeenCalled()
  if (tool === 'select') {
    expect(onCancel).not.toHaveBeenCalled()
    expect(field).not.toHaveFocus()
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
  } else {
    expect(field).toHaveFocus()
  }
  expect(onCancel).toHaveBeenCalledTimes(1)
})

it.each(['Enter', 'Escape', 'Search'])('Ceiling handles %s without taking keys from unrelated fields', (action) => {
  const { model, vop } = buildPipePlanModel()
  const onCancel = jest.fn()
  const submit = jest.fn(() => null)
  const settings = DEFAULT_CEILING_SETTINGS
  const parsed = parseCeilingSettings(settings)
  render(
    <EditorHostProvider host={createLocalEditorHost({ authorityUrl: 'ws://127.0.0.1:3095/sync' })}>
      <input aria-label="Search views" />
      <CeilingToolBar settings={settings} parsed={parsed} onChange={jest.fn()} last={null} onStop={onCancel} />
      <svg><CeilingPlanLayer model={model} view={vop} settings={settings} parsed={parsed} paperPerPixel={0.5}
        paperOf={(e) => ({ x: e.clientX, y: e.clientY })} submit={submit} hint={jest.fn()} onResult={jest.fn()} onCancel={onCancel} /></svg>
    </EditorHostProvider>,
  )
  const hit = screen.getByTestId('ceiling-hit')
  for (const [clientX, clientY] of [[20, 20], [80, 20], [80, 70]]) fireEvent.pointerDown(hit, { button: 0, clientX, clientY })
  const field = screen.getByLabelText(action === 'Search' ? 'Search views' : 'Height above floor')
  field.focus()
  if (action === 'Enter') {
    fireEvent.keyDown(field, { key: 'Enter' })
    expect(submit).toHaveBeenCalledTimes(1)
    return
  }
  fireEvent.keyDown(field, { key: 'Escape' })
  if (action === 'Search') {
    expect(field).toHaveFocus()
    expect(onCancel).toHaveBeenCalledTimes(1)
    return
  }
  expect(onCancel).not.toHaveBeenCalled()
  fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
  expect(onCancel).toHaveBeenCalledTimes(1)
})

test('Enter finishes a plan route after choosing a system', async () => {
  HTMLElement.prototype.scrollIntoView ??= () => undefined
  const { model, vop } = buildPipePlanModel()
  const bridge = makeBridge({ tool: 'route' })
  const finish = jest.spyOn(bridge.tools, 'finishRoute')
  render(<>
    <svg><ModelDrawingLayer model={model} view={vop} bridge={bridge} paperOf={() => null} paperMmPerPx={0.5} /></svg>
    <RoutePanel choices={{ ...DEFAULT_ROUTE, kind: 'pipe', system: 'new:domestic_cold_water' }} onChange={jest.fn()}
      systems={[{ id: 'drain', kind: 'sanitary', domain: 'pipe', name: 'Waste' }]} levels={[]} levelId={null}
      onLevel={jest.fn()} pointCount={2} finishBlocked={null} onFinish={jest.fn()} onStop={jest.fn()} />
  </>)
  const system = screen.getByTestId('route-system')
  fireEvent.keyDown(system, { key: 'ArrowDown' })
  fireEvent.keyDown(await screen.findByRole('option', { name: 'Waste' }), { key: 'Enter' })
  await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull())
  fireEvent.keyDown(document.activeElement!, { key: 'Enter' })
  expect(finish).toHaveBeenCalledTimes(1)
  const field = screen.getByTestId('route-elevation')
  field.focus()
  fireEvent.keyDown(field, { key: 'Enter', isComposing: true })
  fireEvent.keyDown(field, { key: 'Enter', repeat: true })
  expect(finish).toHaveBeenCalledTimes(1)
  fireEvent.keyDown(field, { key: 'Enter' })
  expect(finish).toHaveBeenCalledTimes(2)
})

test('Architecture tools leave fields and dialog buttons alone and keep shortcuts after a ribbon menu closes', () => {
  const { model } = buildPipePlanModel()
  const publish = jest.fn()
  render(<>
    <ArchitectureWorkflow outlet={{ publish }} services={{
      actorName: 'Jo', projectId: 'p', model, levelId: 'L1', selectedIds: [], editBlocked: null, modelToolsOff: false,
      activeTab: 'architecture', submit: jest.fn(), placeType: jest.fn(), choosePlace: jest.fn(), routeAs: jest.fn(),
      notify: jest.fn(), openSheetId: null, onOpenSheet: jest.fn(), newScheduleRequested: false, onNewScheduleClosed: jest.fn(),
      openDiagram: jest.fn(), previewParts: jest.fn(), framePlan: jest.fn(), select: jest.fn(), pickPartAt: () => null, pickPlanPointAt: () => null,
    }} />
    <div role="dialog"><button>Cancel</button></div>
    <input type="search" />
    <div role="toolbar"><button aria-haspopup="menu" aria-expanded={false}>Build</button></div>
    <button aria-haspopup="dialog" aria-expanded={false}>Find a tool</button>
  </>)
  const ribbon: ArchitectureRibbon = publish.mock.calls[0][0].data.ribbon
  act(() => ribbon.setTool('ceiling'))
  expect(screen.getByTestId('architecture-hint')).toBeVisible()
  const cancel = screen.getByRole('button', { name: 'Cancel' })
  expect(fireEvent.keyDown(cancel, { key: 'Enter' })).toBe(true)
  expect(fireEvent.keyDown(cancel, { key: 'Escape' })).toBe(true)
  expect(fireEvent.keyDown(window, { key: 'Enter', repeat: true })).toBe(true)
  expect(fireEvent.keyDown(window, { key: 'Enter' })).toBe(false)
  const search = screen.getByRole('searchbox')
  const searchEscape = fireEvent.keyDown(search, { key: 'Escape' })
  const build = screen.getByRole('button', { name: 'Build' })
  act(() => ribbon.setTool('door'))
  const menuEnter = fireEvent.keyDown(build, { key: 'Enter' })
  const doorSpace = fireEvent.keyDown(screen.getByRole('button', { name: 'Find a tool' }), { key: ' ' })
  act(() => ribbon.setTool('wall'))
  const wallTab = fireEvent.keyDown(build, { key: 'Tab' })
  expect({ searchEscape, menuEnter, doorSpace, wallTab }).toEqual({ searchEscape: true, menuEnter: false, doorSpace: false, wallTab: false })
})

test('the drawing clipboard leaves the rename dialog alone even when the pointer is on the sheet', () => {
  const { model, vop } = buildPipePlanModel()
  const bridge = makeBridge({ selectedIds: ['v-plan'] })
  render(<>
    <svg><ModelDrawingLayer model={model} view={vop} bridge={bridge} paperOf={() => ({ x: 4, y: 4 })} paperMmPerPx={0.5} /></svg>
    <div role="dialog"><button>Cancel</button></div>
  </>)
  fireEvent.pointerMove(screen.getByTestId('model-drawing-hit'))
  const cancel = screen.getByRole('button', { name: 'Cancel' })
  expect(fireEvent.keyDown(cancel, { key: 'c', ctrlKey: true })).toBe(true)
  expect(fireEvent.keyDown(window, { key: 'c', ctrlKey: true })).toBe(false)
})

describe('Renaming a view while Route is active', () => {
  async function startRename(pointer = false, filter = '') {
    const { model, view, vop } = buildPipePlanModel(filter || undefined)
    const bridge = makeBridge({ tool: 'route' })
    const finishRoute = jest.spyOn(bridge.tools, 'finishRoute')
    const rename = jest.fn((): string | null => null)
    const onOpen = jest.fn()
    const original = Symbol('opened copy')
    const panel = (shown: ModelState, canEdit = true, copy = original) => (
      <TooltipProvider>
        <svg><ModelDrawingLayer model={shown} view={vop} bridge={bridge} paperOf={() => null} paperMmPerPx={0.5} /></svg>
        <ViewsSheetsPanel model={shown} openedCopy={copy} canEdit={canEdit} blockedReason="Read only" open={{ kind: 'view', id: view.id }}
          onOpen={onOpen} onRequest={jest.fn()} onRenameView={rename} />
      </TooltipProvider>
    )
    const { rerender } = render(panel(model))
    if (filter) fireEvent.change(screen.getByRole('searchbox'), { target: { value: filter } })
    const menu = screen.getByRole('button', { name: `Actions for view ${view.name}` })
    if (pointer) fireEvent.pointerDown(menu, { button: 0, ctrlKey: false })
    else fireEvent.keyDown(menu, { key: 'Enter' })
    fireEvent.click(await screen.findByRole('menuitem', { name: /Rename/ }))
    const input = await screen.findByRole('textbox', { name: `Rename view ${view.name}` })
    await waitFor(() => expect(input).toHaveFocus())
    const remoteRename = (name = 'Ground floor') => rerender(panel(run(model, { type: 'rename_view', viewId: view.id, name })))
    // A fresh fork has another id but the same documents. Use the selector
    // that supplies the views panel with its slice of a branch switch.
    const documents = selectModelForZones(new Set(['documents']))
    let version = 0
    let shown = documents({ ...EMPTY_SNAPSHOT, model }, undefined)
    const switchModel = (modelId: string) => {
      shown = documents({ ...EMPTY_SNAPSHOT, version: ++version, model: { ...model, modelId }, changedIds: new Set<string>() }, shown)
      if (shown) rerender(panel(shown))
    }
    const regroup = () => rerender(panel(run(model, { type: 'set_view_properties', viewId: view.id, props: { discipline: 'plumbing', browserGroup: 'Plumbing / Gas' } })))
    const remove = () => rerender(panel(run(model, { type: 'delete_view', viewId: view.id })))
    const restore = () => rerender(panel(model, true, Symbol('restored')))
    return { input, rename, onOpen, bridge, finishRoute, remoteRename, switchModel, regroup, remove, restore, readOnly: () => rerender(panel(model, false)) }
  }

  it('keeps a draft in view when regrouped under collapsed folders', async () => {
    const { input, regroup, rename } = await startRename()
    fireEvent.change(input, { target: { value: 'Plan in progress' } })
    fireEvent.click(screen.getByTestId('views-sheets-collapse-all'))
    regroup()
    const moved = screen.getByTestId('view-rename-input-v-plan')
    expect(moved).toHaveValue('Plan in progress')
    expect(moved).toHaveFocus()
    fireEvent.click(screen.getByRole('button', { name: 'Expand all groups' }))
    fireEvent.click(screen.getByRole('button', { name: 'Collapse all groups' }))
    fireEvent.keyDown(moved, { key: 'Escape' })
    expect(screen.getByTestId('views-section-toggle')).toHaveAttribute('aria-expanded', 'false')
    expect(rename).not.toHaveBeenCalled()
  })

  it('drops a queued Rename when a restore lands as the menu closes', async () => {
    const { model, view } = buildPipePlanModel()
    const panel = (copy: symbol) => (
      <TooltipProvider>
        <ViewsSheetsPanel model={model} openedCopy={copy} canEdit blockedReason="" open={{ kind: 'view', id: view.id }}
          onOpen={jest.fn()} onRequest={jest.fn()} onRenameView={jest.fn()} />
      </TooltipProvider>
    )
    const { rerender } = render(panel(Symbol('before')))
    const actions = screen.getByRole('button', { name: `Actions for view ${view.name}` })
    fireEvent.keyDown(actions, { key: 'Enter' })
    fireEvent.click(await screen.findByRole('menuitem', { name: /Rename/ }))
    rerender(panel(Symbol('restored')))
    // The menu releases focus on the next task after unmount.
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
    expect(screen.queryByRole('textbox', { name: /Rename view/ })).toBeNull()
  })

  it('discards a draft when a restored copy has the same model, view and name', async () => {
    const { input, restore, rename } = await startRename()
    fireEvent.change(input, { target: { value: 'From the previous copy' } })
    restore()
    expect(screen.queryByTestId('view-rename-input-v-plan')).not.toBeInTheDocument()
    expect(rename).not.toHaveBeenCalled()
  })

  it('keeps the caret in a rename when a remote folder change moves the row', async () => {
    const { input, regroup, rename } = await startRename()
    fireEvent.change(input, { target: { value: 'Power plan' } })
    if (!(input instanceof HTMLInputElement)) throw new Error('Expected the name field')
    input.setSelectionRange(1, 4)
    regroup()
    const moved = screen.getByTestId('view-rename-input-v-plan')
    expect(moved).not.toBe(input)
    expect(moved).toHaveFocus()
    expect(moved).toMatchObject({ selectionStart: 1, selectionEnd: 4 })
    expect(rename).not.toHaveBeenCalled()
  })

  it('keeps a draft copyable after the view is deleted, without offering a write', async () => {
    const { input, remoteRename, remove, rename } = await startRename()
    fireEvent.change(input, { target: { value: 'Keep this draft' } })
    remoteRename()
    remove()
    const draft = screen.getByDisplayValue('Keep this draft')
    expect(draft).toHaveAttribute('readonly')
    expect(draft).toHaveFocus()
    expect(screen.getByRole('alert')).toHaveTextContent(/no longer available/i)
    fireEvent.keyDown(draft, { key: 'Enter' })
    fireEvent.blur(draft)
    expect(rename).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(draft).not.toBeInTheDocument()
  })

  it('does not pass a held rename key on to Route after the input closes', async () => {
    const { input, bridge, finishRoute, rename } = await startRename()
    fireEvent.change(input, { target: { value: 'Floor power' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(rename).toHaveBeenCalledTimes(1)
    expect(input).not.toBeInTheDocument()
    for (const key of ['Enter', 'Escape']) fireEvent.keyDown(document.body, { key, repeat: true })
    expect(finishRoute).not.toHaveBeenCalled()
    expect(bridge.stopTool).not.toHaveBeenCalled()
  })

  it('focuses an edit opened with the pointer and saves a changed name once on blur', async () => {
    const { input, rename } = await startRename(true)
    fireEvent.change(input, { target: { value: '  Power plan  ' } })
    fireEvent.blur(input)
    expect(rename).toHaveBeenCalledTimes(1)
    expect(rename).toHaveBeenCalledWith(expect.objectContaining({ id: 'v-plan' }), 'Power plan', 'wave6-osnap')
    expect(input).not.toBeInTheDocument()
  })

  it('does not write the original name back on blur after a remote rename', async () => {
    const { input, rename, remoteRename } = await startRename()
    remoteRename()
    fireEvent.blur(input)
    expect(rename).not.toHaveBeenCalled()
    expect(input).toHaveValue('Level 1 Plan')
    expect(input).toHaveAttribute('readonly')
    expect(screen.getByRole('alert')).toHaveTextContent('Ground floor')
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(screen.getByText('Ground floor')).toBeVisible()
  })

  it('keeps focus in Search when a refused rename moves between the tree and the results', async () => {
    const { input, rename } = await startRename()
    rename.mockReturnValueOnce('That name is in use.')
    fireEvent.change(input, { target: { value: 'Power plan' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    const search = screen.getByRole('searchbox')
    act(() => search.focus())
    for (const value of ['p', 'plan', '']) {
      fireEvent.change(search, { target: { value } })
      expect(search).toHaveFocus()
      expect(screen.getByTestId('view-rename-input-v-plan')).toHaveValue('Power plan')
      expect(screen.getByRole('alert')).toHaveTextContent('That name is in use.')
    }
    expect(rename).toHaveBeenCalledTimes(1)
  })

  it('drops a refused rename on a branch switch even when the same view exists on both branches', async () => {
    const { input, rename, switchModel } = await startRename()
    rename.mockReturnValueOnce('That name is in use.')
    fireEvent.change(input, { target: { value: 'Power plan' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    for (const branch of ['other', 'wave6-osnap']) {
      switchModel(branch)
      expect(screen.getByText('Level 1 Plan')).toBeVisible()
      expect(screen.queryByTestId('view-rename-input-v-plan')).toBeNull()
    }
    expect(rename).toHaveBeenCalledTimes(1)
  })

  it('keeps the draft available for copying if someone else renamed the view', async () => {
    const { input, rename, onOpen, remoteRename } = await startRename(false, 'Pipework')
    fireEvent.change(input, { target: { value: 'Power plan' } })
    remoteRename()
    fireEvent.keyDown(input, { key: 'Enter' })
    fireEvent.blur(input)
    expect(screen.getByRole('alert')).toHaveTextContent('Ground floor')
    expect(input).toHaveValue('Power plan')
    const search = screen.getByRole('searchbox')
    act(() => search.focus())
    fireEvent.change(search, { target: { value: 'Ground floor' } })
    remoteRename('Entry')
    expect(screen.getByRole('alert')).toHaveTextContent('Entry')
    fireEvent.keyDown(search, { key: 'Enter' })
    expect(onOpen).not.toHaveBeenCalled()
    expect(search).toHaveFocus()
    expect(input).toHaveValue('Power plan')
    fireEvent.keyDown(input, { key: 'Escape' })
    expect(screen.getByText('No matching views or sheets')).toBeVisible()
    expect(rename).not.toHaveBeenCalled()
  })

  it('cancels a rename on Escape without saving on blur or stopping Route', async () => {
    const { input, rename, bridge } = await startRename()
    fireEvent.change(input, { target: { value: 'Never save this' } })
    act(() => {
      fireEvent.keyDown(input, { key: 'Escape' })
      fireEvent.blur(input)
    })
    expect(rename).not.toHaveBeenCalled()
    expect(bridge.stopTool).not.toHaveBeenCalled()
    expect(screen.getByText('Level 1 Plan')).toBeVisible()
    // Once the menu and field are closed, Escape reaches Route again.
    const trigger = screen.getByRole('button', { name: 'Actions for view Level 1 Plan' })
    trigger.focus()
    fireEvent.keyDown(trigger, { key: 'Escape' })
    expect(bridge.stopTool).toHaveBeenCalledTimes(1)
  })

  it('shows a refusal and lets Enter retry the edit without finishing Route', async () => {
    const { input, rename, finishRoute } = await startRename()
    rename.mockReturnValueOnce('That name is in use.')
    fireEvent.change(input, { target: { value: 'Power plan' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(screen.getByRole('alert')).toHaveTextContent('That name is in use.')
    fireEvent.keyDown(input, { key: 'Enter', repeat: true })
    expect(rename).toHaveBeenCalledTimes(1)
    fireEvent.change(input, { target: { value: '  Lighting plan  ' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(rename).toHaveBeenCalledTimes(2)
    expect(rename).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'v-plan' }), 'Lighting plan', 'wave6-osnap')
    expect(finishRoute).not.toHaveBeenCalled()
    expect(input).not.toBeInTheDocument()
  })

  it('leaves Enter and Escape on Cancel to the rename, even with a route started', async () => {
    const { input, rename, finishRoute, bridge, regroup, remove } = await startRename()
    rename.mockReturnValue('That name is in use.')
    fireEvent.change(input, { target: { value: 'Lighting plan' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    const cancel = () => screen.getByRole('button', { name: 'Cancel' })
    act(() => cancel().focus())
    regroup()
    expect(cancel()).toHaveFocus()
    expect(fireEvent.keyDown(cancel(), { key: 'Enter' })).toBe(true) // native button activation
    expect(finishRoute).not.toHaveBeenCalled()
    remove()
    expect(cancel()).toHaveFocus()
    fireEvent.keyDown(cancel(), { key: 'Escape' })
    expect(bridge.stopTool).not.toHaveBeenCalled()
    expect(screen.queryByDisplayValue('Lighting plan')).not.toBeInTheDocument()
    expect(rename).toHaveBeenCalledTimes(1)
  })

  it('keeps focus on Cancel when the other editor undoes the rename', async () => {
    const { input, remoteRename, finishRoute, rename } = await startRename()
    fireEvent.change(input, { target: { value: 'Power plan' } })
    remoteRename()
    const cancel = screen.getByRole('button', { name: 'Cancel' })
    act(() => cancel.focus())
    remoteRename('Level 1 Plan')
    expect(cancel).toHaveFocus()
    fireEvent.keyDown(cancel, { key: 'Enter' })
    expect(finishRoute).not.toHaveBeenCalled()
    fireEvent.click(cancel)
    expect(input).not.toBeInTheDocument()
    expect(rename).not.toHaveBeenCalled()
  })

  it('does not submit on blur after editing is disabled', async () => {
    const { input, rename, readOnly } = await startRename()
    fireEvent.change(input, { target: { value: 'Lighting plan' } })
    readOnly()
    fireEvent.blur(input)
    expect(rename).not.toHaveBeenCalled()
  })
})

describe('OsnapMarker glyphs & ModelDrawingLayer rAF routing hover + 2-click Trim/Extend', () => {
  it('renders crisp CAD SVG glyphs, tracking guide line, and compact badges', () => {
    const cases: Array<{ kind: 'endpoint' | 'midpoint' | 'intersection' | 'perpendicular' | 'tap'; glyph: string; badge: string }> = [
      { kind: 'endpoint', glyph: 'square', badge: 'END' },
      { kind: 'midpoint', glyph: 'triangle', badge: 'MID' },
      { kind: 'intersection', glyph: 'x', badge: 'INT' },
      { kind: 'perpendicular', glyph: 'perp', badge: 'PERP' },
      { kind: 'tap', glyph: 'circle-crosshair', badge: 'TAP' },
    ]
    for (const c of cases) {
      const { container, unmount } = render(
        <svg>
          <OsnapMarker
            snap={{
              kind: c.kind,
              paper: { x: 50, y: 60 },
              paperPoint: { x: 50, y: 60 },
              modelPoint: { x: 1000, y: 2000, z: 2700 },
              label: c.kind,
              trackingFrom: { x: 10, y: 60 },
            }}
          />
        </svg>,
      )
      expect(container.querySelector(`[data-osnap-glyph="${c.glyph}"]`)).not.toBeNull()
      expect(container.querySelector('[data-testid="model-osnap-tracking-line"]')).not.toBeNull()
      expect(container.querySelector('[data-testid="model-osnap-badge"]')?.textContent).toBe(c.badge)
      unmount()
    }
  })

  it('keeps the hovered part and first-use hint while crossing onto its grip, then clears both off the drawing', async () => {
    const { model: start, vop } = buildPipePlanModel()
    const model = run(start, {
      type: 'place_part', partId: 'panel', typeId: 'distribution', partType: TYPES.panel208, levelId: 'L1',
      position: { x: 5200, y: 3000 }, mark: 'L1', values: { panel_name: 'LP1' },
    }, {
      type: 'place_part', partId: 'outlet', typeId: 'fixture', partType: TYPES.receptacle, levelId: 'L1',
      position: { x: 2000, y: 2200 }, mark: 'R1', values: { voltage: 120, load_va: 180 },
    })
    const host = createLocalEditorHost({ authorityUrl: 'ws://127.0.0.1:3095/sync' })
    const hint = jest.fn()
    const bridge = makeBridge({ hint, hover: id => id ? 'Click to select it.' : null })
    const at = modelToPaperPoint(vop, { x: 2000, y: 2200, z: 0 })
    render(
      <EditorHostProvider host={host}>
        <svg><ModelDrawingLayer model={model} view={vop} bridge={bridge} paperOf={() => at} paperMmPerPx={0.5} /></svg>
      </EditorHostProvider>,
    )
    const hit = screen.getByTestId('model-drawing-hit')
    await act(async () => { fireEvent.pointerMove(hit) })
    const grip = await screen.findByTestId('connect-grip', {}, { timeout: 5000 })
    expect(hint).toHaveBeenLastCalledWith('Drag the + to a panel')
    fireEvent.pointerOut(hit, { relatedTarget: grip })
    expect(screen.getByTestId('connect-grip')).toBe(grip)
    expect(hint).toHaveBeenLastCalledWith('Drag the + to a panel')
    fireEvent.pointerOut(grip, { relatedTarget: document.body })
    expect(screen.queryByTestId('connect-grip')).toBeNull()
    expect(hint).toHaveBeenLastCalledWith(null)
  })

  it('coalesces rapid routing pointermoves via rAF and deduplicates identical hints', () => {
    const { model, vop } = buildPipePlanModel()
    const rafQueue: FrameRequestCallback[] = []
    const origRaf = globalThis.requestAnimationFrame
    const origCancel = globalThis.cancelAnimationFrame
    globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      rafQueue.push(cb)
      return rafQueue.length
    }) as typeof requestAnimationFrame
    globalThis.cancelAnimationFrame = (() => {}) as typeof cancelAnimationFrame

    try {
      const previewRoute = jest.fn(() => 'Same routing hint')
      const hint = jest.fn()
      const bridge = makeBridge({
        tool: 'route',
        hint,
        tools: {
          previewSplit: () => '',
          split: () => '',
          previewRoute,
          clickRoute: () => '',
          finishRoute: () => null,
          cancelRoute: () => false,
          routeLastPoint: () => null,
          routePreviewModel: () => null,
          routeTicks: () => [],
        },
      })
      const p1 = modelToPaperPoint(vop, { x: 100, y: 0, z: 2700 })
      const p2 = modelToPaperPoint(vop, { x: 200, y: 0, z: 2700 })
      const p3 = modelToPaperPoint(vop, { x: 3000, y: 0, z: 2700 })
      let curPaper: Vec2 = p1

      render(
        <svg>
          <ModelDrawingLayer
            model={model}
            view={vop}
            bridge={bridge}
            paperOf={() => curPaper}
            paperMmPerPx={0.5}
          />
        </svg>,
      )

      const hit = screen.getByTestId('model-drawing-hit')
      curPaper = p1
      fireEvent.pointerMove(hit)
      curPaper = p2
      fireEvent.pointerMove(hit)
      curPaper = p3
      fireEvent.pointerMove(hit)

      // 3 rapid raw pointermove events should schedule only 1 rAF solve
      expect(previewRoute).toHaveBeenCalledTimes(0)
      expect(rafQueue).toHaveLength(1)

      act(() => {
        rafQueue.shift()?.(16)
      })
      expect(previewRoute).toHaveBeenCalledTimes(1)
      expect(hint).toHaveBeenCalledTimes(1)

      // A second frame returning the identical hint string should NOT re-emit `bridge.hint`
      curPaper = p2
      fireEvent.pointerMove(hit)
      act(() => {
        rafQueue.shift()?.(32)
      })
      expect(previewRoute).toHaveBeenCalledTimes(2)
      expect(hint).toHaveBeenCalledTimes(1)
    } finally {
      globalThis.requestAnimationFrame = origRaf
      globalThis.cancelAnimationFrame = origCancel
    }
  })

  it('submits trim_extend_runs on 2 clicks in ModelDrawingLayer when tool is trim_extend_corner', () => {
    const { model, vop } = buildPipePlanModel()
    const submit = jest.fn(() => null)
    const bridge = makeBridge({ tool: 'trim_extend_corner', submit })
    const pt1 = modelToPaperPoint(vop, { x: 3000, y: 0, z: 2700 })
    const pt2 = modelToPaperPoint(vop, { x: 7000, y: 3000, z: 2700 })
    let curPaper: Vec2 = pt1

    render(
      <svg>
        <ModelDrawingLayer
          model={model}
          view={vop}
          bridge={bridge}
          paperOf={() => curPaper}
          paperMmPerPx={0.5}
        />
      </svg>,
    )

    const hit = screen.getByTestId('model-drawing-hit')
    curPaper = pt1
    fireEvent.pointerDown(hit, { button: 0, pointerId: 1 })
    fireEvent.pointerUp(hit, { button: 0, pointerId: 1 })
    expect(submit).not.toHaveBeenCalled()
    expect(screen.getByTestId('model-trim-align-primary')).toHaveAttribute('data-element-id', 'p1-s1')

    curPaper = pt2
    fireEvent.pointerDown(hit, { button: 0, pointerId: 1 })
    fireEvent.pointerUp(hit, { button: 0, pointerId: 1 })
    expect(submit).toHaveBeenCalledTimes(1)
    expect(submit).toHaveBeenCalledWith(
      {
        type: 'trim_extend_runs',
        mode: 'corner',
        primaryId: 'p1-s1',
        targetIds: ['p2-s1'],
      },
      'trim/extend runs to corner',
    )
  })
})

it('requires a fresh right press when a model revision remounts the symbol grips after Escape', () => {
  const log = twoLevels('symbol-revision')
  log.ok({ type: 'create_view', viewId: 'plan', name: 'Plan', viewType: 'floor_plan', props: { level: 'L1', scale: 50 } })
  log.ok({
    type: 'place_part', partId: 'stop', typeId: 'type', levelId: 'L1', position: { x: 0, y: 0 }, mark: 'A',
    partType: {
      familyName: 'Stop', typeName: 'Sample', category: 'generic', typeParams: [], typeValues: {}, connectors: [],
      instanceParams: [
        { name: 'w', label: 'Width', kind: 'length', default: 400 },
        { name: 'd', label: 'Depth', kind: 'length', default: 200 },
      ],
      symbol: [{ kind: 'rect', center: [0, 0], size: [{ param: 'w' }, { param: 'd' }] }],
      geometry: [{ kind: 'box', center: [0, 0, 500], size: [600, 300, 1000] }],
      tagFields: ['mark'], source: { kind: 'script' },
    },
  })
  const submit = jest.fn((command: Command) => {
    log.ok({ ...command })
    return null
  })
  const bridge = makeBridge({ selectedIds: ['stop'], submit })
  const draw = () => {
    const plan = log.head.elements.plan
    const { frame } = buildViewScene(log.head, 'plan')
    if (plan?.kind !== 'view' || !frame) throw new Error('Missing plan')
    const view = viewOnPaper(log.head, plan, frame)
    return <svg><ModelDrawingLayer model={log.head} view={view} bridge={bridge} paperOf={() => null} paperMmPerPx={0.1} /></svg>
  }
  const grip = () => {
    const circle = screen.getByTestId('plan-symbol-resize').querySelector('circle')
    if (!circle) throw new Error('Missing grip')
    return circle
  }
  const { rerender } = render(draw())
  const first = grip()
  fireEvent.mouseDown(first, { button: 2, buttons: 2 })
  fireEvent.wheel(first, { buttons: 2, deltaY: -100 })
  expect(screen.getByText(/Plan only/)).toBeInTheDocument()
  fireEvent.keyDown(window, { key: 'Escape' })
  log.ok({ type: 'create_level', levelId: 'L3', name: 'Level 3', elevationMm: 8000 })
  const count = log.log.length
  rerender(draw())
  const next = grip()
  expect(next).not.toBe(first)
  fireEvent.wheel(next, { buttons: 2, deltaY: -100 })
  fireEvent.mouseUp(window, { button: 2 })
  expect(submit).not.toHaveBeenCalled()
  expect(log.log).toHaveLength(count)

  fireEvent.mouseDown(next, { button: 2, buttons: 2 })
  fireEvent.wheel(next, { buttons: 2, deltaY: -100 })
  fireEvent.mouseUp(window, { button: 2 })
  expect(submit).toHaveBeenCalledTimes(1)
  expect(log.log).toHaveLength(count + 1)
  expect(log.head.elements.stop).toMatchObject({ values: { w: expect.closeTo(440), d: expect.closeTo(220) } })
  log.ok({ type: 'undo', revision: log.head.revision })
  expect(log.head.elements.stop).toHaveProperty('values', {})
})
