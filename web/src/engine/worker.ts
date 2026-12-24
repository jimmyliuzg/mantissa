import { type McAggregateSpec, type McChunkSpec, pyodideEngine, pyodidePool } from "./pyodide";
import type { EngineRpcMethod, RunOptions } from "./types";

// One worker owns one Python runtime. Requests are serialized defensively here,
// as well as scheduled across the worker pool in worker-client.ts, so Python
// globals never overlap.
const scope = globalThis as unknown as {
  onmessage: ((event: MessageEvent) => void) | null;
  postMessage: (message: unknown) => void;
};
let queue = Promise.resolve();
scope.onmessage = ({
  data,
}: MessageEvent<{
  id: number;
  kind: "bootstrap" | "run" | "prepare" | "chunk" | "aggregate" | "rpc";
  config?: unknown;
  options?: RunOptions;
  progressive?: boolean;
  chunkSpec?: McChunkSpec;
  aggSpec?: McAggregateSpec;
  method?: EngineRpcMethod;
  params?: unknown;
}>) => {
  queue = queue.then(async () => {
    try {
      await pyodideEngine.bootstrap();
      if (data.kind === "bootstrap") {
        scope.postMessage({ id: data.id, result: undefined });
        return;
      }
      if (data.kind === "run") {
        if (!data.options) throw new Error("Missing run options");
        const result =
          data.progressive && pyodideEngine.runProgressive
            ? await pyodideEngine.runProgressive(data.config, data.options, (partial) => {
                scope.postMessage({ id: data.id, kind: "deterministic", result: partial });
              })
            : await pyodideEngine.run(data.config, data.options);
        scope.postMessage({ id: data.id, result });
        return;
      }
      if (data.kind === "prepare") {
        if (!data.options) throw new Error("Missing prepare options");
        const result = await pyodidePool.prepare(
          data.config,
          data.options,
          Boolean(data.progressive),
          data.progressive
            ? (partial) => {
                scope.postMessage({ id: data.id, kind: "deterministic", result: partial });
              }
            : undefined,
        );
        scope.postMessage({ id: data.id, result });
        return;
      }
      if (data.kind === "chunk") {
        if (!data.chunkSpec) throw new Error("Missing chunkSpec");
        const result = await pyodidePool.runChunk(data.config, data.chunkSpec);
        scope.postMessage({ id: data.id, result });
        return;
      }
      if (data.kind === "aggregate") {
        if (!data.aggSpec) throw new Error("Missing aggSpec");
        const result = await pyodidePool.aggregate(data.config, data.aggSpec);
        scope.postMessage({ id: data.id, result });
        return;
      }
      if (data.kind === "rpc") {
        if (!data.method) throw new Error("Missing rpc method");
        if (!pyodideEngine.callRpc) throw new Error("RPC not supported by pyodideEngine");
        const result = await pyodideEngine.callRpc(data.method, data.config, data.params);
        scope.postMessage({ id: data.id, result });
        return;
      }
      throw new Error(`Unsupported worker message kind: ${String(data.kind)}`);
    } catch (error) {
      scope.postMessage({ id: data.id, error: String(error) });
    }
  });
};
