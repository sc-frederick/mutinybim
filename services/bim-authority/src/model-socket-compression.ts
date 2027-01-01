// SPDX-License-Identifier: Apache-2.0
// Keep large text welcomes and catch-ups compressed for existing clients.
// The hub opts individual binary gzip frames out of this extension.
export const modelSocketCompression = {
  threshold: 1024,
  zlibDeflateOptions: { level: 1 },
  serverNoContextTakeover: true,
  clientNoContextTakeover: true,
};
