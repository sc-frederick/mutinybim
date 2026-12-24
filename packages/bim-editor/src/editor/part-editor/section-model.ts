import {
  allPlanes, isSolidProgramModel, partTypeDefinitionSchema, partTypeIssues, resolveDim,
  type Dim, type PartFeature2, type PartTypeDefinition, type PlaneAxis, type Sketch,
} from '@permitzip/bim-kernel'
import { sumDimensions } from '../parts-list/transform-solid'
import { freshId } from './draft'

export type SectionTool = 'sweep' | 'loft' | 'transition'
export type Section = { shape: string, width: Dim, height: Dim, at: Dim }
export type Segment = { turn: 'straight' | 'left' | 'right', length: number, angle: number }
type Body = Extract<PartFeature2, { kind: 'loft' | 'sweep' }>
export interface SectionDraft {
  name: string
  operation: Body['operation']
  material: string
  axis: PlaneAxis
  sections: Section[]
  path: string
  segments: Segment[]
}

function program(def: PartTypeDefinition) {
  if (!def.model || !isSolidProgramModel(def.model)) throw new Error('Open a solid part to add sections.')
  return def.model
}

function feature(def: PartTypeDefinition, index?: number) {
  if (index === undefined) return
  const f = program(def).features[index]
  if (f?.kind !== 'sweep' && f?.kind !== 'loft') throw new Error('Select a sweep or loft.')
  return f
}

export function profilePlane(def: PartTypeDefinition, id: string) {
  const m = program(def)
  const sketch = m.profiles.find(p => p.id === id)?.sketch
  const plane = m.sketches.find(s => s.id === sketch)?.plane
  return allPlanes(m).find(p => p.id === plane)
}

const scale = (v: Dim, factor: number) => sumDimensions([[v, factor]])
const straight: Segment = { turn: 'straight', length: 300, angle: 90 }

// Offer unassigned, single-loop sketches without silently flattening holes.
export function outlineEdges(s: Sketch) {
  const edges = s.entities.filter(e => e.kind !== 'line' || !e.construction)
  const [e, second] = edges
  if (e && !second) {
    return e.kind === 'circle' || e.kind === 'rectangle' || (e.kind === 'polyline' && e.closed) ? [e.id] : []
  }
  const unmatched = new Set<string>()
  for (const e of edges) {
    if (e.kind !== 'line' && e.kind !== 'arc') return []
    for (const id of e.kind === 'line' ? [e.a,e.b] : [e.start,e.end]) {
      if (!unmatched.delete(id)) unmatched.add(id)
    }
  }
  return unmatched.size ? [] : edges.map(e => e.id)
}

function readSection(def: PartTypeDefinition, id: string): Section {
  const m = program(def)
  const profile = m.profiles.find(p => p.id === id)
  const sketch = m.sketches.find(s => s.id === profile?.sketch)
  const at = profilePlane(def, id)?.offset ?? 0
  const e = sketch?.entities[0]
  if (/^sectionShape\d+$/.test(id) && sketch?.entities.length === 1 && !profile?.holes?.length) {
    if (e?.kind === 'circle' && sketch.constraints.length === 0 && sketch.points.every(p => p.u === 0 && p.v === 0)) return { shape: 'round', width: scale(e.radius, 2), height: 100, at }
    const c = sketch.constraints.find(x => x.kind === 'fix' && x.point === 'tr')
    if (e?.kind === 'rectangle' && sketch.constraints.length === 2 && c?.kind === 'fix' && c.u != null && c.v != null) {
      return { shape: 'rect', width: scale(c.u, 2), height: scale(c.v, 2), at }
    }
  }
  return { shape: 'profile:' + id, at, width: 150, height: 100 }
}

/** The legs of a route this tool drew. Null when the sketch is anything else. */
function readPath(s: Sketch): Segment[] | null {
  if (!/^sectionRoute\d+$/.test(s.id) || s.constraints.length) return null
  const point = (id: string) => s.points.find(p => p.id === id)
  const round = (n: number) => +n.toFixed(8)
  const legs: Segment[] = []
  let a = point('p0')
  if (!a) return null
  for (const [i, e] of s.entities.entries()) {
    const b = point('p' + (i + 1))
    if (!b || e.id !== 'leg' + i) return null
    if (e.kind !== 'arc') {
      legs.push({ ...straight, length: round(Math.hypot(a.u - b.u, a.v - b.v)) })
      a = b
      continue
    }
    const c = point(e.center)
    if (!c) return null
    const r = Math.hypot(c.u - a.u, c.v - a.v)
    const angle = 360 / Math.PI * Math.asin(Math.min(1, Math.hypot(a.u - b.u, a.v - b.v) / (2 * r)))
    legs.push({ turn: e.start === a.id ? 'left' : 'right', length: round(r), angle: round(angle) })
    a = b
  }
  return legs
}

export function sectionDraft(def: PartTypeDefinition, tool: SectionTool, index?: number): SectionDraft {
  const m = program(def)
  const f = feature(def, index)
  const ids = f?.kind === 'loft' ? f.profiles : f ? [f.profile] : []
  const path = f?.kind === 'sweep' ? m.sketches.find(s => s.id === f.path.sketch) : undefined
  const legs = path && readPath(path)
  return {
    name: f?.name ?? tool.charAt(0).toUpperCase() + tool.slice(1),
    operation: f?.operation ?? 'join', material: f?.material ?? '',
    axis: profilePlane(def, ids[0] ?? '')?.axis ?? (tool === 'loft' ? 'z' : 'x'),
    path: legs ? '' : path?.id ?? '', segments: legs ?? [{ ...straight }],
    sections: f ? ids.map(id => readSection(def, id)) : tool === 'sweep'
      ? [{ shape: 'round', at: 0, width: 100, height: 100 }]
      : [{ shape: 'rect', at: 0, width: 300, height: 200 },
        { shape: tool === 'transition' ? 'round' : 'rect', at: 300, width: 150, height: 100 }],
  }
}

type RoutePoint = Sketch['points'][number] & { u: number; v: number }

/** The points of a built path, leg by leg. A bend has the center it turns around. */
export function sweepRoute(segments: Segment[], axis: PlaneAxis, start: number) {
  let u = axis === 'x' ? start : 0, v = axis === 'x' ? 0 : start
  let du = axis === 'x' ? 1 : 0, dv = axis === 'x' ? 0 : 1
  const first: RoutePoint = { id: 'p0', u, v }
  const legs: (Segment & { from: RoutePoint; to: RoutePoint; center?: RoutePoint })[] = []
  let from = first
  for (const [i, segment] of segments.entries()) {
    const { length, turn, angle } = segment
    if (!(length > 0)) throw new Error('Use a positive length or bend radius.')
    let center: RoutePoint | undefined
    if (turn === 'straight') {
      u += du * length
      v += dv * length
    } else {
      if (!(angle > 0 && angle <= 180)) throw new Error('Bends must be greater than 0° and at most 180°.')
      const sign = turn === 'left' ? 1 : -1
      const x = u - sign * dv * length, y = v + sign * du * length
      const theta = sign * angle * Math.PI / 180
      const cos = Math.cos(theta), sin = Math.sin(theta)
      ;[u, v] = [x + cos * (u - x) - sin * (v - y), y + sin * (u - x) + cos * (v - y)]
      ;[du, dv] = [cos * du - sin * dv, sin * du + cos * dv]
      center = { id: 'c' + i, u: x, v: y }
    }
    const to = { id: 'p' + (i + 1), u, v }
    legs.push({ ...segment, from, to, center })
    from = to
  }
  return { start: first, legs }
}

/** Like the script kit, draw tangent lines and counterclockwise arcs. */
export function sweepSketch(id: string, name: string, segments: Segment[], axis: PlaneAxis, start: number): Sketch {
  const route = sweepRoute(segments, axis, start)
  return {
    id, name, plane: axis === 'z' ? 'center_fb' : 'base', constraints: [],
    points: [route.start, ...route.legs.flatMap(({ center, to }) => center ? [center, to] : [to])],
    entities: route.legs.map(({ from, to, center, turn }, i) => center
      ? { id: 'leg' + i, kind: 'arc', center: center.id, start: turn === 'left' ? from.id : to.id, end: turn === 'left' ? to.id : from.id }
      : { id: 'leg' + i, kind: 'line', a: from.id, b: to.id }),
  }
}

export function applySections(def: PartTypeDefinition, d: SectionDraft, index?: number): PartTypeDefinition {
  const m = program(def)
  const old = feature(def, index)
  const num = (v: Dim) => resolveDim(def, {}, v)
  const name = d.name.trim()
  if (!name) throw new Error('Give this feature a name.')
  const label = (suffix: string) => name.slice(0, 80 - suffix.length) + suffix
  const used = [m.features, m.sketches, m.profiles, allPlanes(m)].flatMap(rows => rows.map(r => r.id))
  const next = (prefix: string) => {
    const id = freshId(prefix, used)
    used.push(id)
    return id
  }
  const profiles = [...m.profiles], sketches = [...m.sketches], referencePlanes = [...m.referencePlanes]
  let routeAxis = d.axis
  const placed = d.sections.map(({ shape, width, height, at }, i) => {
    if (shape.startsWith('sketch:')) {
      const sketch = m.sketches.find(s => s.id === shape.slice(7))
      const plane = allPlanes(m).find(p => p.id === sketch?.plane)
      if (!sketch || !plane) throw new Error('Choose an available sketch.')
      routeAxis = plane.axis
      const station = num(plane.offset)
      const id = next('sectionProfile')
      profiles.push({ id, name: sketch.name, sketch: sketch.id, outer: { edges: outlineEdges(sketch) } })
      return { id, shape, width, station }
    }
    if (shape.startsWith('profile:')) {
      const id = shape.slice(8)
      const plane = profilePlane(def, id)
      if (!plane) throw new Error('Choose an available profile.')
      return { id, shape, width, station: num(plane.offset) }
    }
    const x = num(width) / 2, y = num(height) / 2
    if (!(x > 0 && (shape === 'round' || y > 0))) throw new Error('Section sizes must be greater than zero.')
    const station = num(at)
    const title = label(' section ' + (i + 1))
    const plane = next('sectionStation')
    referencePlanes.push({ id: plane, name: title, axis: d.axis, offset: at })
    const s: Sketch = { id: next('sectionOutline'), plane, name: title, points: [], entities: [], constraints: [] }
    if (shape === 'round') {
      s.points.push({ id: 'origin', u: 0, v: 0 })
      s.entities.push({ kind: 'circle', id: 'outline', center: 'origin', radius: scale(width, .5) })
    } else {
      s.points.push({ id: 'bl', u: -x, v: -y }, { id: 'br', u: x, v: -y }, { id: 'tr', u: x, v: y }, { id: 'tl', u: -x, v: y })
      s.entities.push({ kind: 'rectangle', id: 'outline', corners: ['bl', 'br', 'tr', 'tl'] })
      for (const [point, k] of [['bl', -.5], ['tr', .5]] as const) s.constraints.push({ kind: 'fix', point, u: scale(width, k), v: scale(height, k) })
    }
    sketches.push(s)
    const id = next('sectionShape')
    profiles.push({ id, name: title, sketch: s.id, outer: { edges: ['outline'] } })
    return { id, shape, width, station }
  })
  const base = { id: old?.id ?? next('body'), name, operation: d.operation, material: d.material || undefined }
  let body: Body
  const [only, second] = placed
  if (only && !second) {
    const profile = only.id
    let path
    if (old?.kind === 'sweep' && d.path === old.path.sketch) path = old.path
    else {
      let sketch = sketches.find(s => s.id === d.path)
      if (!sketch) {
        const axis = profilePlane(def, profile)?.axis ?? routeAxis
        if (!only.shape.includes(':') && d.segments.some(s => s.turn !== 'straight' && s.length <= num(only.width) / 2))
          throw new Error('Increase the bend radius beyond half the section width.')
        sketch = sweepSketch(next('sectionRoute'), label(' path'), d.segments, axis, only.station)
        sketches.push(sketch)
      }
      path = { sketch: sketch.id, edges: sketch.entities.filter(e => e.kind === 'arc' || (e.kind === 'line' && !e.construction)).map(e => e.id) }
    }
    body = { ...(old?.kind === 'sweep' ? old : {}), ...base, kind: 'sweep', profile, path }
  } else {
    if (new Set(placed.map(p => p.station)).size < placed.length) throw new Error('Place each section at a different distance.')
    body = { ...(old?.kind === 'loft' ? old : {}), ...base, kind: 'loft', profiles: placed.map(p => p.id) }
  }
  const features = [...m.features]
  features[index ?? features.length] = body
  // Only drop our own superseded construction records. Shared profiles,
  // symbol sketches, foreign paths and externally referenced planes survive.
  const prev = old?.kind === 'loft' ? old.profiles : old ? [old.profile] : []
  const keepProfiles = profiles.filter(p => !prev.includes(p.id) || !/^sectionShape\d+$/.test(p.id) ||
    features.some(f => ('profile' in f && f.profile === p.id) || (f.kind === 'loft' && f.profiles.includes(p.id))))
  const unused = new Set(profiles.filter(p => !keepProfiles.includes(p)).map(p => p.sketch))
  if (old?.kind === 'sweep' && /^sectionRoute\d+$/.test(old.path.sketch)) unused.add(old.path.sketch)
  const keepSketches = sketches.filter(s => !unused.has(s.id) || keepProfiles.some(p => p.sketch === s.id) ||
    features.some(f => f.kind === 'sweep' && f.path.sketch === s.id) || m.symbols.some(v => v.sketch === s.id))
  const removed = new Set(sketches.filter(s => !keepSketches.includes(s)).map(s => s.plane))
  const rest = { ...m, features, profiles: keepProfiles, sketches: keepSketches, referencePlanes: [] }
  const refs = JSON.stringify({ ...def, model: rest })
  const planes = referencePlanes.filter(p => !removed.has(p.id) || !/^sectionStation\d+$/.test(p.id) || refs.includes(JSON.stringify(p.id)))
  const result = { ...def, model: { ...rest, referencePlanes: planes } }
  const parsed = partTypeDefinitionSchema.safeParse(result)
  if (!parsed.success) throw new Error(parsed.error.issues[0]?.message ?? 'Check the section sizes.')
  const issue = partTypeIssues(result)[0]
  if (issue) throw new Error(issue.message)
  return result
}
