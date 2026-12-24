// SPDX-License-Identifier: Apache-2.0

import { z } from "zod";
import type { ThermalWorkerRunOptions, ThermalWorkerRunRequest } from "./runner";

const EPJSON_REQUIRED = "Request JSON must include an `epJson` object.";

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** JSON writes a client's NaN as null, which counts as not given. */
const optionalNumber = (field: keyof ThermalWorkerRunOptions) =>
  z.number(`\`options.${field}\` must be a number.`).nullish().transform((value) => value ?? undefined);

const runRequestSchema: z.ZodType<ThermalWorkerRunRequest> = z.looseObject(
  {
    // Checked, never copied: the digest returned to the caller covers this exact document.
    epJson: z.custom<Record<string, unknown>>(isPlainRecord, EPJSON_REQUIRED),
    epw: z.string("Optional `epw` field must be a string.").optional(),
    options: z
      .looseObject(
        {
          inputFingerprint: z.string("`options.inputFingerprint` must be a string.").optional(),
          indoorCoolingTempC: optionalNumber("indoorCoolingTempC"),
          indoorHeatingTempC: optionalNumber("indoorHeatingTempC"),
          indoorRelativeHumidity: optionalNumber("indoorRelativeHumidity"),
          supplyAirDeltaTC: optionalNumber("supplyAirDeltaTC"),
          supplyAirHeatingDeltaTC: optionalNumber("supplyAirHeatingDeltaTC"),
          infiltrationAch: optionalNumber("infiltrationAch"),
          designDayOnly: z.boolean("`options.designDayOnly` must be true or false.").optional(),
          timeoutMs: optionalNumber("timeoutMs"),
        },
        "Optional `options` field must be an object.",
      )
      .optional(),
  },
  EPJSON_REQUIRED,
);

/** Check the parsed body of `POST /v1/run`. `error` says every field that is wrong. */
export function readRunRequest(
  body: unknown,
): { readonly request: ThermalWorkerRunRequest } | { readonly error: string } {
  const read = runRequestSchema.safeParse(body);
  if (read.success) return { request: read.data };
  return { error: [...new Set(read.error.issues.map((issue) => issue.message))].join(" ") };
}
