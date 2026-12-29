import { afterEach, describe, expect, test, vi } from "vitest";
import { effectScope } from "vue";
import { useVersionCheck } from "../src/index.js";

function fakeBrowserWindow(): Window {
	const noop = (): void => {};
	return {
		addEventListener: noop,
		removeEventListener: noop,
		document: {
			visibilityState: "visible",
			addEventListener: noop,
			removeEventListener: noop,
		},
	} as unknown as Window;
}

async function flushMicrotasks(): Promise<void> {
	await Promise.resolve();
	await Promise.resolve();
}

describe("useVersionCheck (vue)", () => {
	afterEach(() => {
		vi.useRealTimers();
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	test("does not start polling during SSR (no window)", async () => {
		const fetcher = vi.fn<() => Promise<string>>(async () => "1");

		// `window` is undefined in the default node test environment, simulating SSR.
		const { state } = useVersionCheck({ currentVersion: "1", intervalMs: 0, fetcher });
		await flushMicrotasks();

		expect(fetcher).not.toHaveBeenCalled();
		expect(state.value.status).toBe("idle");
	});

	test("starts on the client and stops polling when its effect scope is disposed", async () => {
		vi.useFakeTimers();
		vi.stubGlobal("window", fakeBrowserWindow());
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const fetcher = vi.fn<() => Promise<string>>(async () => "1");

		const scope = effectScope();
		const result = scope.run(() => useVersionCheck({ currentVersion: "1", intervalMs: 1000, fetcher }))!;
		await flushMicrotasks();

		expect(fetcher).toHaveBeenCalledTimes(1);
		expect(result.state.value.status).toBe("current");
		expect(warn).not.toHaveBeenCalled();

		scope.stop();
		await vi.advanceTimersByTimeAsync(3000);
		expect(fetcher).toHaveBeenCalledTimes(1);
	});

	test.each(["stop()", "scope disposal"])("settles state when %s aborts an in-flight check", (trigger) => {
		vi.stubGlobal("window", fakeBrowserWindow());
		const fetcher = (): Promise<string> => new Promise(() => {});

		const scope = effectScope();
		const { state, stop } = scope.run(() => useVersionCheck({ currentVersion: "1", intervalMs: 0, fetcher }))!;
		expect(state.value.status).toBe("checking");

		if (trigger === "stop()") stop();
		else scope.stop();

		expect(state.value.status).toBe("idle");
	});

	test.each(["stop()", "scope disposal"])("reflects a manual check() after %s in state", async (trigger) => {
		vi.stubGlobal("window", fakeBrowserWindow());
		let latestVersion = "1";

		const scope = effectScope();
		const { state, check, stop } = scope.run(() =>
			useVersionCheck({ currentVersion: "1", intervalMs: 0, fetcher: async () => latestVersion }),
		)!;
		await flushMicrotasks();
		expect(state.value.status).toBe("current");

		if (trigger === "stop()") stop();
		else scope.stop();
		latestVersion = "2";
		await check();

		expect(state.value).toMatchObject({ status: "update-available", latestVersion: "2", updateAvailable: true });
	});

	test("warns outside an effect scope and stops polling on stop()", async () => {
		vi.useFakeTimers();
		vi.stubGlobal("window", fakeBrowserWindow());
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const fetcher = vi.fn<() => Promise<string>>(async () => "1");

		const { stop } = useVersionCheck({ currentVersion: "1", intervalMs: 1000, fetcher });
		expect(warn).toHaveBeenCalledOnce();

		stop();
		await vi.advanceTimersByTimeAsync(3000);
		expect(fetcher).toHaveBeenCalledTimes(1);
	});
});
