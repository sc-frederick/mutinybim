/** @jest-environment node */
import { once } from "node:events";
import { WebSocket, WebSocketServer } from "ws";
import { welcomeSender } from "@permitzip/bim-sync";
import { modelSocketCompression } from "../model-socket-compression";

test("a client without binary welcomes still receives compressed model server text", async () => {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0, perMessageDeflate: modelSocketCompression });
  await once(server, "listening");
  const address = server.address();
  if (typeof address !== "object" || !address) throw new Error("Missing port");
  const welcome = JSON.stringify({ type: "welcome_part", text: "model data ".repeat(20000), index: 0, count: 2 });
  let record!: (n: number) => void;
  const written = new Promise<number>(resolve => { record = resolve; });
  server.on("connection", (socket, request) => {
    const sender = welcomeSender(socket, text => {
      const start = request.socket.bytesWritten;
      socket.send(text, () => record(request.socket.bytesWritten - start));
    });
    socket.once("message", () => sender.send(welcome));
  });
  const client = new WebSocket(`ws://127.0.0.1:${address.port}`);
  try {
    await once(client, "open");
    const received = once(client, "message");
    client.send(JSON.stringify({ type: "hello" }));
    const [data, binary] = await received;
    expect(binary).toBe(false);
    expect(data.toString()).toBe(welcome);
    expect(client.extensions).toContain("permessage-deflate");
    const bytes = await written;
    expect(bytes).toBeGreaterThan(0);
    expect(bytes).toBeLessThan(welcome.length / 10);
  } finally {
    client.terminate();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
