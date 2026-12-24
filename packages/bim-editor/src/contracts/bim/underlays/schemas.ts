import { z } from "zod";
import type { UnderlayCandidate, UnderlaySegment } from "./formats";

/**
 * The least each answer must hold before a screen can use it. Hosts leave
 * fields out, so whatever a screen can do without isn't asked for here.
 */

export const underlayFilesSchema = z.looseObject({ files: z.array(z.looseObject({})) });

/** Any page: snapping reads only its linework link, and the PDF picker only its page count. */
export const underlayPageInfoSchema = z.looseObject({});

/** A page that is drawn on screen. */
export const underlayPictureSchema = z.looseObject({ width: z.number(), height: z.number(), imageUrl: z.string() });

/** A page can have hundreds of thousands of segments, so only the list is checked. */
export const underlayLineworkSchema = z.looseObject({
  segments: z.custom<readonly UnderlaySegment[]>(Array.isArray, "not a list of segments"),
});

const placeableSchema = z.looseObject({ fileId: z.string(), name: z.string(), format: z.string() });

/** Why a listed drawing can't be picked, or null when it can. */
export function whyUnavailable(file: UnderlayCandidate): string | null {
  if (file.unsupportedReason) return file.unsupportedReason;
  return placeableSchema.safeParse(file).success ? null : "The project didn’t say enough about this drawing to place it.";
}
