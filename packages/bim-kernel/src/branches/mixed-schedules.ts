/**
 * A native schedule and a legacy text table with the same title, placed over
 * each other on one sheet. Shared by merge and rebase, not part of the package.
 */
import { noteText } from "../annotation/rich-text";
import { textBlockFor } from "../annotation/text-note";
import type { DrawingItem, Viewport } from "../documents";
import { parseStructuredBlockTable } from "../drawing/table-blocks";
import type { BimElement, ElementId } from "../types";
import type { ElementAt, MergeConflict, MergeWrite } from "./merge-types";

/** Normalized document/view name for semantic duplicate comparison. */
export function normalizeDocumentName(name: string): string {
  return name.trim().replace(/\s+/g, " ").toLowerCase();
}

export function framesOverlap(a: Pick<Viewport, "center" | "size">, b: Pick<Viewport, "center" | "size">, minOverlapRatio: number): boolean {
  const overlapX = Math.min(a.center.x + a.size.x / 2, b.center.x + b.size.x / 2) - Math.max(a.center.x - a.size.x / 2, b.center.x - b.size.x / 2);
  const overlapY = Math.min(a.center.y + a.size.y / 2, b.center.y + b.size.y / 2) - Math.max(a.center.y - a.size.y / 2, b.center.y - b.size.y / 2);
  if (overlapX <= 1 || overlapY <= 1) return false;
  if (minOverlapRatio <= 0) return true;
  const minArea = Math.min(Math.max(0, a.size.x) * Math.max(0, a.size.y), Math.max(0, b.size.x) * Math.max(0, b.size.y));
  return minArea > 0 && (overlapX * overlapY) / minArea >= minOverlapRatio;
}

type Placement = DrawingItem | Viewport;

export function isPlacement(el: BimElement | null): el is Placement {
  return !!el && (el.kind === "viewport" || (el.kind === "drawing_item" && (el.shape === "text" || el.shape === "field_block"))) && !el.deleted;
}

function mixedScheduleTitle(a: Placement, b: Placement, readView: ElementAt): string | null {
  if (a.kind === b.kind) return null;
  const item = a.kind === "drawing_item" ? a : b;
  const vp = a.kind === "viewport" ? a : b;
  if (item.kind !== "drawing_item" || vp.kind !== "viewport" || item.ownerId !== vp.sheetId) return null;
  const view = readView(vp.viewId);
  if (view?.kind !== "view" || view.deleted || view.viewType !== "schedule") return null;
  if (item.note && (item.note.space !== "paper" || item.note.box.rotation !== 0)) return null;
  const field = item.shape === "field_block" ? item.block : undefined;
  // Computed blocks use the template as an editor caption, not as their printed table.
  if (field?.calc || field?.table) return null;
  const raw = field?.template ?? (item.note ? noteText(item.note.paragraphs) : item.text ?? "");
  if (!raw.includes("|")) return null;
  const table = parseStructuredBlockTable(raw, field?.title);
  if (!table?.title || !table.rows.length) return null;
  const title = normalizeDocumentName(table.title);
  const names = [view.name, view.props?.scheduleV2?.name, view.props?.schedule?.title];
  if (!title || !names.some((s) => typeof s === "string" && normalizeDocumentName(s) === title)) return null;
  if (field) {
    // A field block's final width depends on nearby obstacles. Require its
    // printed top-left inside the viewport rather than guessing its extent.
    const p = item.points[0];
    return p && Math.abs(p.x - vp.center.x) < vp.size.x / 2 - 1 &&
      Math.abs(p.y - vp.center.y) < vp.size.y / 2 - 1 ? table.title : null;
  }
  const block = textBlockFor(item, (p) => p);
  if (!block) return null;
  const { width, height } = block.layout;
  const center = { x: block.origin.x + width / 2, y: block.origin.y + height / 2 };
  return framesOverlap(vp, { center, size: { x: width, y: height } }, 0.25) ? table.title : null;
}

interface MixedScheduleHit<W> {
  readonly write: W;
  readonly conflict: MergeConflict;
}

/** Compare incoming paper placements with retained Main placements after all
 * writes, including removals. Never report a pair that already overlapped.
 * Each conflict comes with the write that caused it. */
export function mixedScheduleHits<W extends MergeWrite>(
  existing: Iterable<BimElement>, main: ElementAt, proposed: ElementAt, writes: readonly W[],
): MixedScheduleHit<W>[] {
  const bySheet = new Map<ElementId, { readonly write: W; readonly next: Placement }[]>();
  const changed = new Set<ElementId>();
  for (const write of writes) {
    const { elementId, record } = write;
    changed.add(elementId);
    if (!isPlacement(record)) continue;
    const sheet = record.kind === "viewport" ? record.sheetId : record.ownerId;
    const list = bySheet.get(sheet) ?? [];
    list.push({ write, next: record });
    bySheet.set(sheet, list);
  }
  if (!bySheet.size) return [];
  const blocked = new Map<ElementId, MixedScheduleHit<W>>();
  for (const prior of existing) {
    if (!isPlacement(prior) || changed.has(prior.id)) continue;
    const sheet = prior.kind === "viewport" ? prior.sheetId : prior.ownerId;
    for (const { write, next } of bySheet.get(sheet) ?? []) {
      if (next.kind === prior.kind || blocked.has(next.id)) continue;
      const title = mixedScheduleTitle(next, prior, proposed);
      if (!title) continue;
      const old = main(next.id);
      if (isPlacement(old) && mixedScheduleTitle(old, prior, main)) continue;
      blocked.set(next.id, { write, conflict: {
        elementId: next.id, kind: "duplicate_document", duplicateOfElementId: prior.id,
        words: 'Schedule "' + title + '" on sheet ' + sheet + ' would overlap a legacy table and a native schedule (' +
          next.id + ' and ' + prior.id + '). Remove the old table or reposition the incoming document.',
      } });
    }
  }
  return [...blocked.values()];
}
