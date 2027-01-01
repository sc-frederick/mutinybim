import type { Command, ModelState, ViewElement } from '@permitzip/bim-kernel'

/** Sections of the full-page Procore-style Project Hub tab. */
export type ProjectHubSection = 'storybook' | 'schedule' | 'pricing' | 'coordination' | 'change-orders' | 'governance' | 'versions' | 'pull-requests'

/** What the canvas shows: the live 3D model (or looking straight down at it), a saved view, a sheet, or the full-page Project Hub. */
export type OpenItem =
  | { readonly kind: 'pdf'; readonly id: string }
  | { readonly kind: 'model'; readonly mode: '3d' | 'plan' }
  | { readonly kind: 'view'; readonly id: string }
  | { readonly kind: 'sheet'; readonly id: string }
  | { readonly kind: 'hub'; readonly section: ProjectHubSection }

/** Send one command; null when it is on its way, or the plain reason it was refused. */
export type SubmitCommand = (command: Command, undoLabel?: string) => string | null

export function viewRenameRefusal(view: ViewElement, modelId: string, live: ModelState | null | undefined, confirmed: ModelState | null | undefined): string | null {
  if (live?.modelId !== modelId) return 'The model changed. Reopen the view to rename it.'
  const current = live.elements[view.id]
  if (current?.kind !== 'view' || current.deleted) return 'This view is no longer available.'
  if (current.name !== view.name) return `This view is now “${current.name}”. Cancel and reopen it to rename it.`
  // A pending edit is replayed over a collaborator's saved name. A second
  // rename would use that newer revision without showing the name it replaces.
  const saved = confirmed?.elements[view.id]
  // A new local view has no saved name to overwrite. Its rename queues after creation.
  if (confirmed?.modelId === modelId && !saved) return null
  if (saved?.kind !== 'view' || saved.deleted || saved.name !== current.name) return 'A change to this view is still saving. Wait for it to finish, then try again.'
  return null
}

export type CreatableViewType = 'floor_plan' | 'ceiling_plan' | 'section' | 'elevation' | 'three_d' | 'detail'

export const VIEW_TYPE_LABEL: Record<ViewElement['viewType'], string> = {
  floor_plan: 'Floor plan',
  ceiling_plan: 'Ceiling plan',
  section: 'Section',
  elevation: 'Elevation',
  three_d: '3D view',
  detail: 'Detail view (drawing-only)',
  schedule: 'Schedule',
  profile: 'Profile',
  chart: 'Chart',
}

/** Views with no live model behind them: they open as their drawing, and have no lines, linked models or discipline to set. */
export const isDrawingOnlyView = (view: Pick<ViewElement, 'viewType'>): boolean => view.viewType === 'detail' || view.viewType === 'chart'

/** Drag payload when a view is dragged from the panel onto a sheet. */
export const VIEW_DRAG_TYPE = 'application/x-mutinybim-view'

export function newId(prefix: string): string {
  return `${prefix}-${crypto.randomUUID()}`
}

export function sameOpen(a: OpenItem, b: OpenItem): boolean {
  if (a.kind === 'model' && b.kind === 'model') return a.mode === b.mode
  if (a.kind === 'view' && b.kind === 'view') return a.id === b.id
  if (a.kind === 'pdf' && b.kind === 'pdf') return a.id === b.id
  if (a.kind === 'sheet' && b.kind === 'sheet') return a.id === b.id
  if (a.kind === 'hub' && b.kind === 'hub') return a.section === b.section
  return false
}
