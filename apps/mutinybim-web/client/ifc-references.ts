// SPDX-License-Identifier: Apache-2.0
import { toast } from "sonner";
import { z } from "zod";
import type { EditorLinkedModelsPort, EditorReferenceInfo, EditorReferencesPort } from "@permitzip/bim-editor-host";
import { readAnswer } from "@permitzip/bim-editor/contracts/read-answer";
import { uploadFile } from "./upload";

const sessionReference: z.ZodType<EditorReferenceInfo> = z.looseObject({
  id: z.string(), label: z.string(), discipline: z.string(), bytes: z.number(), url: z.string(),
  ifcPlacement: z.array(z.array(z.number())).nullable(), source: z.string().optional(),
  parametersSource: z.string().optional(), versionIds: z.array(z.string()).optional(),
});

export function hostedReferences(model: string, writable: boolean) {
  const base = "/api/models/" + encodeURIComponent(model) + "/uploads/ifc";
  const valid = (url: string) => url.startsWith(base + "/") && /^[a-f0-9-]{36}$/.test(url.slice(base.length + 1));
  const canWrite = () => writable && !new URLSearchParams(location.search).has("branch");
  const mainOnly = () => Response.json({ error: "Manage shared IFC references on Main." }, { status: 403 });
  const post = (body: unknown) => !canWrite() ? Promise.resolve(mainOnly()) : fetch(base, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  // Staging lives only in this dialog. No provisional reference is visible to collaborators.
  const staged = new Map<string, { request: object; fileId?: string }>();
  const linkedModels: EditorLinkedModelsPort = {
    async list(_, { signal }) {
      const result = await fetch(base, { signal, cache: "no-store" });
      if (canWrite() || !result.ok) return result;
      return Response.json({ ...await result.json(), canEdit: false });
    },
    async startUpload({ request }) {
      if (!canWrite() || !request || typeof request !== "object") return mainOnly();
      const versionId = crypto.randomUUID();
      staged.set(versionId, { request });
      return Response.json({ versionId, referenceId: "referenceId" in request && typeof request.referenceId === "string" ? request.referenceId : versionId, sourcePath: versionId });
    },
    async putFile({ sourcePath, file }, progress) {
      const pending = staged.get(sourcePath);
      if (!canWrite() || !pending || !(file instanceof File)) throw new Error("Choose the IFC again.");
      const controller = new AbortController();
      const done = uploadFile(model, file, controller.signal, percent => progress(percent / 100))
        .then(id => { pending.fileId = id; })
        .catch(error => { staged.delete(sourcePath); throw error; });
      return { done, cancel: () => controller.abort() };
    },
    async convert({ versionId }) {
      const item = staged.get(versionId);
      staged.delete(versionId);
      if (!item?.fileId) return Response.json({ error: "Choose the IFC again." }, { status: 409 });
      return post({ ...item.request, fileId: item.fileId, action: "link" });
    },
    update: ({ referenceId, patch }) => post({ action: "update", referenceId, patch }),
    unlink: ({ referenceId }) => post({ action: "unlink", referenceId }),
  };
  const references: EditorReferencesPort = {
    bytes: async ({ url }, options) => valid(url) ? fetch(url, { signal: options?.signal, cache: "no-store" }) : new Response(null, { status: 404 }),
    read: async () => Response.json({ available: false }),
  };
  return {
    linkedModels, references,
    async sessionReferences(_project: string, signal?: AbortSignal): Promise<EditorReferenceInfo[]> {
      try {
        const rows = await readAnswer(fetch(base + "?session", { signal, cache: "no-store" }), z.array(z.unknown()), "load the linked models");
        // One link this page can't read must not take the others with it.
        const refs = rows.flatMap(row => sessionReference.safeParse(row).data ?? []);
        if (rows.length && !refs.length) throw new Error("No readable references");
        if (refs.length < rows.length) toast.warning("Some linked models could not be read and are missing here. Reload before coordinating against them.");
        return refs.filter(ref => valid(ref.url));
      } catch {
        signal?.throwIfAborted();
        toast.warning("Linked models are unavailable. Reload before coordinating against them.");
        return [];
      }
    },
  };
}
