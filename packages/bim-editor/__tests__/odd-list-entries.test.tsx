import { act, renderHook, waitFor } from '@testing-library/react'
import { loadAddOns } from '../src/contracts/building-model/add-ons'
import { asRevision, DEFAULT_SETTINGS, type ModelState } from '@permitzip/bim-kernel'
import { DEFAULT_LINT_CONFIG } from '@permitzip/bim-lint'
import type { EditorDataAnswer } from '@permitzip/bim-editor-host'
import { useCoordinationFrom } from '../src/editor/coordination/use-coordination'
import { savedFlight } from '../src/editor/orientation/camera-paths'
import { loadTitleBlocksFrom } from '../src/editor/views-sheets/title-blocks-client'

const answer = (body: unknown, status = 200): EditorDataAnswer => ({
  ok: status < 400, status, json: async () => body, text: async () => JSON.stringify(body),
})
const model: ModelState = { modelId: 'm', revision: asRevision(1), elements: {}, connections: [], settings: DEFAULT_SETTINGS }
const good = { findingId: 'clash-1', rule: 'test.rule', reason: 'Seen on site', acceptedBy: 'Sam', acceptedAt: '2026-01-01' }
const odd = { findingId: 'clash-2', acceptedAt: 7 }

beforeAll(async () => { await loadAddOns() })
afterEach(() => jest.restoreAllMocks())

test('an odd title block leaves the others in the list, and an answer that is not a list is refused', async () => {
  const error = jest.spyOn(console, 'error').mockImplementation(() => undefined)
  const port = (body: unknown, status?: number) => ({ list: async () => answer(body, status), makeDefault: async () => answer({}) })
  const list = { choices: [{ id: 'a', name: 'Studio', extra: 1 }, { id: 'b', name: 4 }], defaultId: null, canWrite: true, later: 'kept' }
  await expect(loadTitleBlocksFrom(port(list))).resolves.toEqual(list)
  await expect(loadTitleBlocksFrom(port({ defaultId: null, canWrite: true }))).rejects.toThrow("can't read the app's answer")
  await expect(loadTitleBlocksFrom(port({ error: 'Sign in first.' }, 401))).rejects.toThrow('Sign in first.')
  expect(error).toHaveBeenCalledTimes(1)
})

test('coordination keeps every acceptance when one is odd, on loading and after a save', async () => {
  const save = jest.fn(async () => answer({ acceptances: [good, odd, { ...good, findingId: 'clash-3' }] }))
  const port = { read: async () => answer({ settings: DEFAULT_LINT_CONFIG, acceptances: [odd, good], linked: [], linkedNote: null, projectName: null }), save }
  const { result } = renderHook(() => useCoordinationFrom(port, 'project', model.modelId, model))
  await waitFor(() => expect(result.current.state).toMatchObject({ status: 'ready', unmatched: [odd, good] }))
  await act(() => result.current.retract('clash-9', 'No longer needed'))
  await waitFor(() => expect(result.current.state).toMatchObject({ unmatched: [{ findingId: 'clash-1' }, { findingId: 'clash-2' }, { findingId: 'clash-3' }] }))
})

test('coordination shows the server\'s own refusal', async () => {
  jest.spyOn(console, 'error').mockImplementation(() => undefined)
  const port = { read: async () => answer({ error: 'This project is closed.' }, 403), save: async () => answer({}) }
  const { result } = renderHook(() => useCoordinationFrom(port, 'project', model.modelId, model))
  await waitFor(() => expect(result.current.state).toEqual({ status: 'error', message: 'This project is closed.' }))
})

test('a saved flight is read only when every waypoint has a time, an eye and a target', () => {
  const at = { x: 1, y: 2, z: 3 }
  expect(savedFlight.safeParse([{ eye: at, target: at, seconds: 0 }]).success).toBe(true)
  expect(savedFlight.safeParse([{ eye: at, target: at, seconds: 0 }, { eye: at, seconds: 4 }]).success).toBe(false)
  expect(savedFlight.safeParse(null).success).toBe(false)
})
