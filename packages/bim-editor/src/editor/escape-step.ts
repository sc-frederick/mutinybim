/**
 * Esc always leaves a tool, matching the "Esc to stop" hint, in every view.
 * A nested state backs out one step first (a field being typed in, a drag, a
 * route with points), and the next Esc stops the tool. Review video (Nov 6,
 * 11:03, 13:01, 16:16): Esc didn't leave routing, three times. On a
 * printed plan the drawing's Route layer answered "Nothing is being routed.
 * Choose Select in the ribbon"; in 3D a focused Route field swallowed it.
 */

import { typingInField } from './input/typing-in-field'

/** Tools, as the person names what they are doing. */
const DOING: Readonly<Record<string, string>> = {
  route: 'routing',
  place: 'placing',
  move: 'moving',
  split: 'splitting',
  measure: 'measuring',
  box: 'box selecting',
}

/** "routing", "placing"… for a model or drawing tool; a generic word for one this list doesn't name. */
export function doingWord(tool: string): string {
  return DOING[tool] ?? 'using this tool'
}

/** Menus, dialogs and inline edits that cancel on Esc must see it before a tool can blur the field. */
const OWNS_KEYS = '[data-inline-edit],[role="dialog"],[role="alertdialog"],[role="menu"],[role="listbox"],[data-radix-popper-content-wrapper]'

/** Keep picker keystrokes inside the popup, even before focus leaves its trigger. */
export function pickerOwnsKey(target: EventTarget | null): boolean {
  return typeof Element !== 'undefined' && target instanceof Element &&
    !!target.closest('[role="listbox"],[role="combobox"][aria-expanded="true"]')
}

function ownsEscape(target: EventTarget | null): boolean {
  return pickerOwnsKey(target) || (typeof Element !== 'undefined' && target instanceof Element &&
    !!target.closest(`${OWNS_KEYS},[aria-haspopup][aria-expanded="true"]`))
}

/** Give text, inline actions and popups their keys before a drawing tool consumes them. */
export function controlOwnsKey(e: KeyboardEvent, allowSelectEnter = false): boolean {
  // Saving or cancelling can unmount the field while the key is still down.
  if (e.repeat && (e.key === 'Enter' || e.key === 'Escape')) return true
  if (typingInField(e.target) && !(allowSelectEnter && e.key === 'Enter' && e.target instanceof HTMLSelectElement)) return true
  if (!(e.target instanceof Element)) return false
  // A closed picker returns focus to its trigger. By the time Enter
  // bubbles to the 3D view the same key may already have reopened it.
  if (e.key === 'Escape' || e.eventPhase === Event.CAPTURING_PHASE) {
    if (ownsEscape(e.target)) return true
  } else if (e.target.closest(OWNS_KEYS)) return true
  return !!e.target.closest('[data-view-actions]') && (e.key === 'Enter' || e.key === ' ' || e.key === 'ArrowDown')
}

/** React also bubbles keystrokes from a portal through its logical parent. */
export function localShortcut(event: { defaultPrevented: boolean; target: EventTarget; currentTarget: Element }): boolean {
  return !event.defaultPrevented && event.target instanceof Node &&
    event.currentTarget.contains(event.target) && !pickerOwnsKey(event.target)
}

function isField(target: EventTarget | null): target is HTMLElement {
  if (typeof HTMLElement === 'undefined' || !(target instanceof HTMLElement)) return false
  return target.isContentEditable || target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT'
}

/**
 * Esc pressed while typing in a tool's own field (Route's width, Place
 * part's height): the field to leave, so the next Esc reaches the tool. Null
 * when it isn't Esc, nothing is armed, something else already handled it, or
 * the field belongs to a dialog or menu that closes on Esc by itself.
 */
export function escapeLeavesField(e: { readonly key: string; readonly target: EventTarget | null; readonly defaultPrevented: boolean }, toolActive: boolean): HTMLElement | null {
  if (e.key !== 'Escape' || e.defaultPrevented || !toolActive || !isField(e.target)) return null
  return ownsEscape(e.target) ? null : e.target
}

/** A picker runs in capture. Never blur a field before it can cancel its own edit. */
export function escapeStopsPick(e: KeyboardEvent, consume: 'stopPropagation' | 'preventDefault'): boolean {
  if (e.key !== 'Escape' || e.repeat || e.defaultPrevented || ownsEscape(e.target)) return false
  // Preserve each picker's capture behavior. Passing a consumed Escape
  // on to a form can submit it on blur or close a pane with unsaved text.
  e[consume]()
  return true
}

/** What the hint says after Esc left a field. */
export function leftFieldHint(tool: string): string {
  return `Left the field. Esc again stops ${doingWord(tool)}.`
}

export type DrawingEscapeStep = 'cancel-drag' | 'cancel-route' | 'stop-tool' | null

/**
 * Esc on a drawing (a printed plan, section or a sheet's viewport) with a
 * model tool on: back out one step, else stop the tool. Select has nothing to
 * stop, so the drawing's own Esc (clear the selection) runs.
 */
export function drawingEscapeStep(state: { readonly tool: string; readonly dragging: boolean; readonly routeInProgress: boolean }): DrawingEscapeStep {
  if (state.dragging) return 'cancel-drag'
  if (state.tool === 'route' && state.routeInProgress) return 'cancel-route'
  if (state.tool !== 'select') return 'stop-tool'
  return null
}

/** What the hint says when Esc stopped a tool. */
export function stoppedToolHint(tool: string): string {
  return `Stopped ${doingWord(tool)}. Pick a tool in the ribbon to start again.`
}
