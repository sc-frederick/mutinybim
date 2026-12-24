// SPDX-License-Identifier: Apache-2.0
import { uploadFile } from "./upload";

/** The Files page draws these parts, so a missing one is a page this script can't run on. */
function part<T>(found: T | null | undefined, name: string): T {
  if (found === null || found === undefined) throw new Error(`The upload form has no ${name}.`);
  return found;
}

for (const root of document.querySelectorAll<HTMLElement>("[data-upload-model]")) {
  const model = part(root.dataset.uploadModel, "model");
  const picker = part(root.querySelector<HTMLInputElement>("input"), "file picker");
  const status = part(root.querySelector<HTMLElement>("[role=status]"), "status line");
  const cancel = part(root.querySelector<HTMLElement>("[data-cancel]"), "cancel button");
  const progress = part(root.querySelector<HTMLElement>("[data-progress]"), "progress");
  const bar = part(progress.querySelector<HTMLElement>("[role=progressbar]"), "progress bar");
  const indicator = part(bar.querySelector<HTMLElement>("[data-slot=progress-indicator]"), "progress indicator");
  function update(percent: number) {
    bar.setAttribute("aria-valuenow", String(percent));
    indicator.style.transform = `translateX(-${100 - percent}%)`;
    status.textContent = percent === 100 ? "Verifying file…" : `Uploading ${picker.files?.[0]?.name} · ${percent}%`;
    cancel.hidden = percent === 100;
  }
  picker.onchange = async () => {
    const file = picker.files?.[0];
    if (!file) return;
    const controller = new AbortController();
    cancel.onclick = () => controller.abort();
    progress.hidden = false;
    picker.disabled = true;
    update(0);
    try {
      await uploadFile(model, file, controller.signal, update);
      location.replace(location.pathname);
    } catch (error) {
      status.textContent = error instanceof Error ? error.message : "Upload failed.";
      picker.value = "";
      picker.disabled = false;
      cancel.hidden = progress.hidden = true;
    }
  };
}
