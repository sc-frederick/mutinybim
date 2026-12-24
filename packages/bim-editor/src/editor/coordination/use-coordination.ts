'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { z } from 'zod'
import type { ModelState } from '@permitzip/bim-kernel'
import { activeLintRules, DEFAULT_LINT_CONFIG, LintEngine, lintConfigSchema, type Finding, type LintConfig, type LinkedModelIndex } from '@permitzip/bim-lint'
import type { EditorDataHost } from '@permitzip/bim-editor-host'
import { useOptionalEditorHost } from '@permitzip/bim-editor/host'
import { EditorServiceUnavailableError } from '@permitzip/bim-editor/host/unavailable'
import { readAnswer } from '../../contracts/read-answer'
import { requireAddOns } from '../../contracts/building-model/add-ons'

/**
 * Manage › Coordination's data: the person's lint settings, accepted
 * findings and the linked models' index from the server, and the findings
 * from the same lint engine the agent's edits run, here in the browser over
 * the model the person has open. Recomputed when the model changes.
 */

export interface Acceptance {
  readonly findingId: string
  readonly rule: string
  readonly reason: string
  readonly acceptedBy: string
  readonly acceptedAt: string
}

interface ServerState {
  readonly settings: LintConfig
  readonly acceptances: readonly Acceptance[]
  readonly linked: readonly LinkedModelIndex[]
  readonly linkedNote: string | null
  readonly projectName: string | null
}

// List entries are only checked to be objects, so one with an odd field doesn't hide the others.
const isObject = (v: unknown) => typeof v === 'object' && v !== null
const settings: z.ZodType<LintConfig> = z.looseObject(lintConfigSchema.shape)
const acceptances = z.array(z.custom<Acceptance>(isObject, 'not an acceptance'))
const serverState: z.ZodType<ServerState> = z.looseObject({
  settings,
  acceptances,
  linked: z.array(z.custom<LinkedModelIndex>(isObject, 'not a linked model')),
  // A host may leave these two out.
  linkedNote: z.string().nullish().transform((v) => v ?? null),
  projectName: z.string().nullish().transform((v) => v ?? null),
})
const saved = z.looseObject({ acceptances: acceptances.nullish(), settings: settings.nullish() })

export type CoordinationState =
  | { readonly status: 'loading'; readonly message: string }
  | { readonly status: 'error'; readonly message: string }
  | {
      readonly status: 'ready'
      readonly open: readonly Finding[]
      readonly accepted: ReadonlyArray<{ readonly finding: Finding; readonly acceptance: Acceptance }>
      /** Active acceptances that match no finding in this check (another check's, elements changed, or never a real finding). */
      readonly unmatched: readonly Acceptance[]
      readonly settings: LintConfig
      readonly linkedCount: number
      readonly linkedNote: string | null
      readonly notAvailable: ReadonlyArray<{ readonly rule: string; readonly reason: string | null }>
      readonly availableRuleCount: number
      /** What rules ran on but couldn't judge, in words. */
      readonly partlyChecked: ReadonlyArray<{ readonly rule: string; readonly count: number; readonly message: string }>
      readonly modelId: string
      readonly revision: number
    }

/** A rule's title, else its id. Read when shown: the add-ons' rules (pressurization, …) join the built-ins once the host installs them. */
export function ruleTitle(rule: string): string {
  return activeLintRules().find((r) => r.id === rule)?.title ?? rule
}

const COORDINATION = 'Coordination (lint settings, accepted findings and linked models)'

// Standalone editors have the model and engine but no project coordination service.
// Never treat a failed server read as a local check or imply that linked data was read.
const LOCAL_CHECKS: ServerState = {
  settings: DEFAULT_LINT_CONFIG, acceptances: [], linked: [], projectName: null,
  linkedNote: 'Local checks only. Linked models and saved acceptances are unavailable.',
}

export function useCoordinationFrom(port: EditorDataHost['coordination'], projectId: string, modelId: string, model: ModelState | null) {
  const capabilities = useOptionalEditorHost()?.capabilities ?? null
  const [remote, setServer] = useState<ServerState | null>(null)
  const server = port ? remote : LOCAL_CHECKS
  const [state, setState] = useState<CoordinationState>({ status: 'loading', message: 'Loading coordination settings and linked models (the first time a linked model is read takes a few seconds)…' })
  const [chosen, setConfig] = useState<LintConfig | null>(null)
  const config = chosen ?? server?.settings ?? DEFAULT_LINT_CONFIG
  const engineRef = useRef<{ engine: LintEngine; linked: readonly LinkedModelIndex[] } | null>(null)
  const [reload, setReload] = useState(0)
  const localRetry = port ? 0 : reload

  useEffect(() => {
    if (!port) return
    let cancelled = false
    readAnswer(port.read({ projectId, modelId }), serverState, 'load coordination')
      .then((s) => {
        if (cancelled) return
        setServer(s)
        setConfig((c) => c ?? s.settings)
      })
      .catch((err: unknown) => {
        console.error('[coordination] loading failed', err)
        if (!cancelled) setState({ status: 'error', message: err instanceof Error ? err.message : 'Loading coordination failed' })
      })
    return () => {
      cancelled = true
    }
  }, [port, projectId, modelId, reload])

  useEffect(() => {
    if (!server || !model) return
    let cancelled = false
    // A tick first so the loading state paints before the check runs.
    const timer = setTimeout(() => {
      if (cancelled) return
      try {
        const acceptedIds = new Set(server.acceptances.map((a) => a.findingId))
        // The rules of the add-ons this model pins (and this deployment has) run with the built-in ones.
        const { all, availability } = requireAddOns().host.withPinnedPacks(model, () => {
          let held = engineRef.current
          if (!held || held.linked !== server.linked) {
            held = { engine: new LintEngine(), linked: server.linked }
            held.engine.build(model, server.linked)
            engineRef.current = held
          } else if (held.engine.model !== model) {
            held.engine.build(model, server.linked)
          }
          return {
            all: held.engine.check({ config, accepted: acceptedIds, includeAccepted: true, projectName: server.projectName }),
            availability: held.engine.availability(config),
          }
        })
        const byId = new Map(server.acceptances.map((a) => [a.findingId, a]))
        const found = new Set(all.map((f) => f.id))
        setState({
          status: 'ready',
          open: all.filter((f) => !acceptedIds.has(f.id)),
          accepted: all.flatMap((f) => {
            const acceptance = byId.get(f.id)
            return acceptance ? [{ finding: f, acceptance }] : []
          }),
          unmatched: server.acceptances.filter((a) => !found.has(a.findingId)),
          settings: config,
          linkedCount: server.linked.length,
          linkedNote: server.linkedNote,
          notAvailable: availability.filter((r) => !r.available).map(({ rule, reason }) => ({ rule, reason })),
          availableRuleCount: availability.filter((r) => r.available).length,
          partlyChecked: availability.flatMap(({ notChecked }) => (notChecked ? [{ rule: notChecked.rule, count: notChecked.count, message: notChecked.message }] : [])),
          modelId: model.modelId,
          revision: model.revision,
        })
      } catch (err) {
        console.error('[coordination] the check failed', err)
        setState({ status: 'error', message: err instanceof Error ? `The check failed: ${err.message}` : 'The check failed' })
      }
    }, 30)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [server, model, config, localRetry])

  const post = useCallback(
    async (body: Record<string, unknown>) => {
      if (!port) throw new EditorServiceUnavailableError(COORDINATION, capabilities)
      return readAnswer(port.save({ projectId, modelId, body }), saved, 'save the coordination change')
    },
    [port, capabilities, projectId, modelId],
  )

  const accept = useCallback(
    async (finding: Finding, reason: string) => {
      const r = await post({ action: 'accept', finding_id: finding.id, rule: finding.rule, reason })
      setServer((s) => (s && r.acceptances ? { ...s, acceptances: r.acceptances } : s))
    },
    [post],
  )

  const retract = useCallback(
    async (findingId: string, reason: string) => {
      const r = await post({ action: 'retract', finding_id: findingId, reason })
      setServer((s) => (s && r.acceptances ? { ...s, acceptances: r.acceptances } : s))
    },
    [post],
  )

  const saveSettings = useCallback(
    async (next: LintConfig) => {
      const r = await post({ action: 'settings', settings: next })
      if (r.settings) setConfig(r.settings)
    },
    [post],
  )

  const retry = useCallback(() => {
    setState({ status: 'loading', message: 'Loading coordination settings and linked models…' })
    setReload((n) => n + 1)
  }, [])

  const currentIndex = useCallback(() => engineRef.current?.engine, [])
  return { state, config, currentIndex, localOnly: !port, setConfig, accept, retract, saveSettings, retry }
}
