import { afterEach, describe, expect, it, vi } from "vitest";

function fakeRuntime() {
  return {
    globals: { set: vi.fn() },
    runPythonAsync: vi.fn().mockResolvedValue(undefined),
    loadPackage: vi.fn().mockResolvedValue(undefined),
    unpackArchive: vi.fn().mockResolvedValue(undefined),
  };
}

function fakeFetchOk(buffer = new ArrayBuffer(8)) {
  return vi.fn().mockResolvedValue({
    ok: true,
    status: 200,
    arrayBuffer: vi.fn().mockResolvedValue(buffer),
  });
}

afterEach(() => {
  delete window.loadPyodide;
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe("engine bootstrap", () => {
  it("loads numpy and unpacks the local wheel without micropip, staying unready until smoke test finishes", async () => {
    let release!: () => void;
    const wheelBuffer = new Uint8Array([1, 2, 3, 4]).buffer;
    const fetchMock = fakeFetchOk(wheelBuffer);
    vi.stubGlobal("fetch", fetchMock);

    const runtime = fakeRuntime();
    runtime.runPythonAsync.mockReturnValue(
      new Promise<void>((resolve) => {
        release = resolve;
      }),
    );
    window.loadPyodide = vi.fn().mockResolvedValue(runtime);

    const { pyodideEngine } = await import("../src/engine/pyodide");
    const first = pyodideEngine.bootstrap();
    const second = pyodideEngine.bootstrap();
    await vi.waitFor(() => expect(runtime.runPythonAsync).toHaveBeenCalledTimes(1));

    expect(pyodideEngine.isReady()).toBe(false);
    await expect(
      pyodideEngine.run({}, { simulations: 1, method: "gaussian", seed: 42 }),
    ).rejects.toThrow(/not bootstrapped/);

    release();
    await Promise.all([first, second]);

    expect(pyodideEngine.isReady()).toBe(true);
    expect(window.loadPyodide).toHaveBeenCalledTimes(1);
    expect(runtime.loadPackage).toHaveBeenCalledTimes(1);
    expect(runtime.loadPackage).toHaveBeenCalledWith(["numpy"]);
    const loadedPackages = runtime.loadPackage.mock.calls.flat(2) as string[];
    expect(loadedPackages).not.toContain("micropip");
    expect(loadedPackages).not.toContain("click");
    expect(loadedPackages).not.toContain("tabulate");

    const expectedBase = (
      (import.meta as { env?: { BASE_URL?: string } }).env?.BASE_URL ?? "/"
    ).replace(/\/$/, "");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringMatching(
        new RegExp(`^${expectedBase}/vendor/mantissa-\\d+\\.\\d+\\.\\d+-py3-none-any\\.whl$`),
      ),
    );
    expect(runtime.unpackArchive).toHaveBeenCalledTimes(1);
    expect(runtime.unpackArchive).toHaveBeenCalledWith(wheelBuffer, "wheel");
  });

  it("allows clean retry after wheel fetch fails with non-ok status or network error", async () => {
    const wheelBuffer = new ArrayBuffer(16);
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, status: 404, arrayBuffer: vi.fn() })
      .mockRejectedValueOnce(new Error("network failed"))
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        arrayBuffer: vi.fn().mockResolvedValue(wheelBuffer),
      });
    vi.stubGlobal("fetch", fetchMock);

    const firstRuntime = fakeRuntime();
    const secondRuntime = fakeRuntime();
    const thirdRuntime = fakeRuntime();
    window.loadPyodide = vi
      .fn()
      .mockResolvedValueOnce(firstRuntime)
      .mockResolvedValueOnce(secondRuntime)
      .mockResolvedValueOnce(thirdRuntime);

    const { pyodideEngine } = await import("../src/engine/pyodide");
    await expect(pyodideEngine.bootstrap()).rejects.toThrow(/404/);
    expect(pyodideEngine.isReady()).toBe(false);

    await expect(pyodideEngine.bootstrap()).rejects.toThrow("network failed");
    expect(pyodideEngine.isReady()).toBe(false);

    await pyodideEngine.bootstrap();
    expect(pyodideEngine.isReady()).toBe(true);
    expect(thirdRuntime.unpackArchive).toHaveBeenCalledWith(wheelBuffer, "wheel");
    expect(thirdRuntime.runPythonAsync).toHaveBeenCalledTimes(1);
  });

  it("allows clean retry after unpackArchive fails", async () => {
    const fetchMock = fakeFetchOk(new ArrayBuffer(12));
    vi.stubGlobal("fetch", fetchMock);

    const broken = fakeRuntime();
    broken.unpackArchive.mockRejectedValueOnce(new Error("corrupt wheel"));
    const good = fakeRuntime();
    window.loadPyodide = vi.fn().mockResolvedValueOnce(broken).mockResolvedValueOnce(good);

    const { pyodideEngine } = await import("../src/engine/pyodide");
    await expect(pyodideEngine.bootstrap()).rejects.toThrow("corrupt wheel");
    expect(pyodideEngine.isReady()).toBe(false);

    await pyodideEngine.bootstrap();
    expect(pyodideEngine.isReady()).toBe(true);
    expect(good.unpackArchive).toHaveBeenCalledTimes(1);
    expect(good.runPythonAsync).toHaveBeenCalledTimes(1);
  });
});
