import { afterEach, describe, expect, test, vi } from "vitest";
import { resolveBuildId } from "../src/build-id.js";
import { fetchJsonVersion } from "../src/fetch-json-version.js";
import {
	VersionCheckError,
	createVersionChecker,
	defaultLifecycleMinIntervalMs,
	isUpdateAvailable,
	resolveVersionId,
} from "../src/index.js";

class FakeEventTarget {
	private readonly listeners = new Map<string, Set<EventListener>>();

	addEventListener(eventName: string, listener: EventListener): void {
		const listeners = this.listeners.get(eventName) ?? new Set<EventListener>();
		listeners.add(listener);
		this.listeners.set(eventName, listeners);
	}

	removeEventListener(eventName: string, listener: EventListener): void {
		this.listeners.get(eventName)?.delete(listener);
	}

	dispatch(eventName: string): void {
		for (const listener of this.listeners.get(eventName) ?? []) {
			listener(new Event(eventName));
		}
	}
}

class FakeDocument extends FakeEventTarget {
	visibilityState: DocumentVisibilityState = "visible";
}

class FakeWindow extends FakeEventTarget {
	readonly document = new FakeDocument();
}

async function flushMicrotasks(): Promise<void> {
	await Promise.resolve();
	await Promise.resolve();
}

describe("build id resolver", () => {
	test("uses the explicit build id first and trims it", async () => {
		await expect(
			resolveBuildId({
				buildId: " explicit-id ",
				env: {
					VERSION_CHECK_BUILD_ID: "env-id",
					SOURCE_COMMIT: "source-id",
					VERCEL_GIT_COMMIT_SHA: "vercel-id",
					CI_COMMIT_SHA: "gitlab-id",
					GITHUB_SHA: "github-id",
				},
			}),
		).resolves.toBe("explicit-id");
	});

	test("uses VERSION_CHECK_BUILD_ID before other environment sources", async () => {
		await expect(
			resolveBuildId({
				env: {
					VERSION_CHECK_BUILD_ID: " version-check-env ",
					SOURCE_COMMIT: "source-id",
					VERCEL_GIT_COMMIT_SHA: "vercel-id",
					CI_COMMIT_SHA: "gitlab-id",
					GITHUB_SHA: "github-id",
				},
			}),
		).resolves.toBe("version-check-env");
	});

	test("uses SOURCE_COMMIT before Vercel and GitHub sources", async () => {
		await expect(
			resolveBuildId({
				env: {
					VERSION_CHECK_BUILD_ID: " ",
					SOURCE_COMMIT: " source-commit ",
					VERCEL_GIT_COMMIT_SHA: "vercel-id",
					CI_COMMIT_SHA: "gitlab-id",
					GITHUB_SHA: "github-id",
				},
			}),
		).resolves.toBe("source-commit");
	});

	test("uses VERCEL_GIT_COMMIT_SHA before GitLab and GitHub sources", async () => {
		await expect(
			resolveBuildId({
				env: {
					VERCEL_GIT_COMMIT_SHA: " vercel-id ",
					CI_COMMIT_SHA: "gitlab-id",
					GITHUB_SHA: "github-id",
				},
			}),
		).resolves.toBe("vercel-id");
	});

	test("uses CI_COMMIT_SHA before GITHUB_SHA", async () => {
		await expect(
			resolveBuildId({
				env: {
					CI_COMMIT_SHA: " gitlab-id ",
					GITHUB_SHA: "github-id",
				},
			}),
		).resolves.toBe("gitlab-id");
	});

	test("uses GITHUB_SHA before local-dev", async () => {
		await expect(
			resolveBuildId({
				env: {
					GITHUB_SHA: " github-id ",
				},
			}),
		).resolves.toBe("github-id");
	});

	test("uses local-dev when every source is empty", async () => {
		await expect(
			resolveBuildId({
				buildId: " ",
				env: {
					VERSION_CHECK_BUILD_ID: "",
					SOURCE_COMMIT: " ",
					VERCEL_GIT_COMMIT_SHA: "",
					CI_COMMIT_SHA: " ",
					GITHUB_SHA: " ",
				},
			}),
		).resolves.toBe("local-dev");
	});
});

describe("version comparison", () => {
	test("resolves common version payload shapes", () => {
		expect(resolveVersionId(" build-1 ")).toBe("build-1");
		expect(resolveVersionId({ version: "1.2.3" })).toBe("1.2.3");
		expect(resolveVersionId({ buildId: "next-build" })).toBe("next-build");
		expect(resolveVersionId({ id: "deploy-id" })).toBe("deploy-id");
		expect(resolveVersionId({ sha: "abc123" })).toBe("abc123");
	});

	test("rejects empty or unsupported payloads", () => {
		expect(() => resolveVersionId("")).toThrow(TypeError);
		expect(() => resolveVersionId({ tag: "1.0.0" })).toThrow(TypeError);
	});

	test("detects changed deployed identity by default", () => {
		expect(isUpdateAvailable("1.0.0", { version: "1.0.1" })).toBe(true);
		expect(isUpdateAvailable({ buildId: "a" }, { buildId: "a" })).toBe(false);
	});

	test("allows custom comparison logic", () => {
		expect(
			isUpdateAvailable("2.0.0", "1.0.0", ({ currentVersion, latestVersion }) => {
				return JSON.stringify(latestVersion) > JSON.stringify(currentVersion);
			}),
		).toBe(false);
	});
});

describe("createVersionChecker", () => {
	afterEach(() => {
		vi.useRealTimers();
		vi.unstubAllGlobals();
	});

	test("polls on the configured interval and stops cleanly", async () => {
		vi.useFakeTimers();

		let latestVersion = "1";
		const checker = createVersionChecker({
			currentVersion: "1",
			intervalMs: 1000,
			checkImmediately: false,
			fetcher: async () => latestVersion,
		});

		checker.start();
		expect(checker.isRunning()).toBe(true);

		await vi.advanceTimersByTimeAsync(1000);
		expect(checker.getState()).toMatchObject({
			status: "current",
			updateAvailable: false,
			latestVersion: "1",
		});

		latestVersion = "2";
		await vi.advanceTimersByTimeAsync(1000);
		expect(checker.getState()).toMatchObject({
			status: "update-available",
			updateAvailable: true,
			latestVersion: "2",
		});

		checker.stop();
		expect(checker.isRunning()).toBe(false);

		latestVersion = "3";
		await vi.advanceTimersByTimeAsync(1000);
		expect(checker.getState().latestVersion).toBe("2");
	});

	test("subscribes and unsubscribes listeners", async () => {
		const checker = createVersionChecker({
			currentVersion: "1",
			fetcher: async () => "2",
		});
		const seenStatuses: string[] = [];

		const unsubscribe = checker.subscribe((state) => {
			seenStatuses.push(state.status);
		});

		await checker.check();
		expect(seenStatuses).toEqual(["checking", "update-available"]);

		unsubscribe();
		await checker.check();
		expect(seenStatuses).toEqual(["checking", "update-available"]);
	});

	test("checks again from browser lifecycle events and removes listeners on stop", async () => {
		const fakeWindow = new FakeWindow();
		let checks = 0;
		const checker = createVersionChecker({
			currentVersion: "1",
			intervalMs: 0,
			checkImmediately: false,
			minIntervalMs: 0,
			getWindow: () => fakeWindow as unknown as Window,
			fetcher: async () => {
				checks += 1;
				return checks > 1 ? "2" : "1";
			},
		});

		checker.start();

		fakeWindow.dispatch("focus");
		await flushMicrotasks();
		expect(checks).toBe(1);
		expect(checker.getState().status).toBe("current");

		fakeWindow.document.visibilityState = "hidden";
		fakeWindow.document.dispatch("visibilitychange");
		await flushMicrotasks();
		expect(checks).toBe(1);

		fakeWindow.document.visibilityState = "visible";
		fakeWindow.document.dispatch("visibilitychange");
		await flushMicrotasks();
		expect(checks).toBe(2);
		expect(checker.getState().updateAvailable).toBe(true);

		checker.stop();
		fakeWindow.dispatch("focus");
		fakeWindow.dispatch("online");
		fakeWindow.document.dispatch("visibilitychange");
		await flushMicrotasks();
		expect(checks).toBe(2);
	});

	test("captures fetcher errors without throwing from check", async () => {
		const error = new Error("network down");
		const checker = createVersionChecker({
			currentVersion: "1",
			fetcher: async () => {
				throw error;
			},
		});

		await expect(checker.check()).resolves.toMatchObject({
			status: "error",
			error,
			updateAvailable: false,
		});
	});

	test("isolates a throwing subscriber from the check result and other subscribers", async () => {
		const reportError = vi.fn<(error: unknown) => void>();
		vi.stubGlobal("reportError", reportError);

		const checker = createVersionChecker({
			currentVersion: "1",
			fetcher: async () => "1",
		});

		const seen: string[] = [];
		checker.subscribe(() => {
			throw new Error("bad subscriber");
		});
		checker.subscribe((state) => {
			seen.push(state.status);
		});

		const result = await checker.check();

		expect(result.status).toBe("current");
		expect(seen).toEqual(["checking", "current"]);
		expect(reportError).toHaveBeenCalledTimes(2);
	});

	test("a superseded check never emits a stale intermediate state", async () => {
		let resolveLatest!: (value: string) => void;
		const latestFetch = new Promise<string>((resolve) => {
			resolveLatest = resolve;
		});
		const signals: AbortSignal[] = [];
		const checker = createVersionChecker({
			currentVersion: "1",
			checkImmediately: false,
			intervalMs: 0,
			fetcher: ({ signal }) => {
				signals.push(signal);
				return signals.length === 1 ? Promise.resolve("1") : latestFetch;
			},
		});

		const statuses: string[] = [];
		checker.subscribe((state) => statuses.push(state.status));

		const superseded = checker.check();
		const latest = checker.check();

		expect(signals.map((signal) => signal.aborted)).toEqual([true, false]);

		await superseded;
		await flushMicrotasks();

		expect(checker.getState().status).toBe("checking");

		resolveLatest("2");
		await latest;

		expect(checker.getState()).toMatchObject({ status: "update-available", latestVersion: "2", updateAvailable: true });
		expect(statuses.filter((status) => status === "update-available")).toHaveLength(1);
	});

	test("a check superseded from inside compare does not settle over the newer check", async () => {
		let resolveNewer!: (value: string) => void;
		const newerFetch = new Promise<string>((resolve) => {
			resolveNewer = resolve;
		});
		let fetches = 0;
		let newer: Promise<unknown> | undefined;
		const checker = createVersionChecker({
			currentVersion: "1",
			fetcher: () => {
				fetches += 1;
				return fetches === 1 ? Promise.resolve("2") : newerFetch;
			},
			compare: ({ latestVersion }) => {
				newer ??= checker.check();
				return latestVersion !== "1";
			},
		});

		await checker.check();
		expect(checker.getState()).toMatchObject({ status: "checking", updateAvailable: false });

		resolveNewer("3");
		await newer;
		expect(checker.getState()).toMatchObject({ status: "update-available", latestVersion: "3" });
	});

	test("a check superseded from inside now does not settle over the newer check", async () => {
		const versions = ["2", "3"];
		let clock = 0;
		let newer: Promise<unknown> | undefined;
		const checker = createVersionChecker({
			currentVersion: "1",
			fetcher: async () => versions.shift() ?? "unexpected",
			now: () => {
				clock += 1;
				// The first call stamps the start of the check, the second its result.
				if (clock === 2) newer = checker.check();
				return clock;
			},
		});
		const latestVersions: unknown[] = [];
		checker.subscribe((state) => latestVersions.push(state.latestVersion));

		await checker.check();
		await newer;

		expect(latestVersions).toEqual([undefined, undefined, "3"]);
	});

	test("a check stopped from inside compare does not settle after stop()", async () => {
		const checker = createVersionChecker({
			currentVersion: "1",
			fetcher: async () => "2",
			compare: () => {
				checker.stop();
				return true;
			},
		});
		const statuses: string[] = [];
		checker.subscribe((state) => statuses.push(state.status));

		await checker.check();

		expect(statuses).toEqual(["checking", "idle"]);
	});

	test("stop() aborts an in-flight check and ignores its late result", async () => {
		let resolveFetch!: (value: string) => void;
		let signal: AbortSignal | undefined;
		const checker = createVersionChecker({
			currentVersion: "1",
			intervalMs: 0,
			fetcher: (context) => {
				signal = context.signal;
				return new Promise<string>((resolve) => {
					resolveFetch = resolve;
				});
			},
		});
		const statuses: string[] = [];
		checker.subscribe((state) => statuses.push(state.status));

		checker.start();
		checker.stop();

		expect(signal?.aborted).toBe(true);
		expect(checker.getState().status).toBe("idle");

		resolveFetch("2");
		await flushMicrotasks();

		expect(checker.getState()).toMatchObject({ status: "idle", updateAvailable: false });
		expect(statuses).toEqual(["checking", "idle"]);
	});

	test("stop() during a check restores the previous result", async () => {
		const checker = createVersionChecker({
			currentVersion: "1",
			fetcher: async () => "2",
		});
		await checker.check();

		const stopped = checker.check();
		checker.stop();
		await stopped;

		expect(checker.getState()).toMatchObject({ status: "update-available", latestVersion: "2", updateAvailable: true });
	});

	test("a stopped check whose fetch then rejects does not report an error", async () => {
		const checker = createVersionChecker({
			currentVersion: "1",
			fetcher: ({ signal }) =>
				new Promise<string>((_resolve, reject) => {
					signal.addEventListener("abort", () => reject(new Error("aborted")));
				}),
		});
		const statuses: string[] = [];
		checker.subscribe((state) => statuses.push(state.status));

		const stopped = checker.check();
		checker.stop();
		await stopped;

		expect(statuses).toEqual(["checking", "idle"]);
	});

	test("a failed check stopped from inside now does not report an error after stop()", async () => {
		let clock = 0;
		const checker = createVersionChecker({
			currentVersion: "1",
			fetcher: async () => {
				throw new Error("network down");
			},
			now: () => {
				clock += 1;
				// The first call stamps the start of the check, the second its failure.
				if (clock === 2) checker.stop();
				return clock;
			},
		});
		const statuses: string[] = [];
		checker.subscribe((state) => statuses.push(state.status));

		await checker.check();

		expect(statuses).toEqual(["checking", "idle"]);
	});

	test("a check started by an abort listener survives the stop() that aborted the previous one", async () => {
		let newer: Promise<unknown> | undefined;
		const checker = createVersionChecker({
			currentVersion: "1",
			fetcher: async ({ signal }) => {
				if (newer === undefined) {
					signal.addEventListener("abort", () => {
						newer = checker.check();
					});
				}
				return "2";
			},
		});

		const stopped = checker.check();
		checker.stop();
		await stopped;
		await newer;

		expect(checker.getState()).toMatchObject({ status: "update-available", latestVersion: "2" });
	});

	test("a check started by an abort listener during check() replaces the outer one", async () => {
		const signals: AbortSignal[] = [];
		const checker = createVersionChecker({
			currentVersion: "1",
			fetcher: async ({ signal }) => {
				signals.push(signal);
				if (signals.length === 1) signal.addEventListener("abort", () => void checker.check());
				return "2";
			},
		});

		const first = checker.check();
		await Promise.all([first, checker.check()]);

		// In fetch order: the first check, the abort listener's check, the outer check.
		expect(signals.map((signal) => signal.aborted)).toEqual([true, false, true]);
	});

	test("throttles lifecycle checks by default", async () => {
		const fakeWindow = new FakeWindow();
		let clock = 0;
		let checks = 0;
		const checker = createVersionChecker({
			currentVersion: "1",
			intervalMs: 0,
			checkImmediately: false,
			getWindow: () => fakeWindow as unknown as Window,
			now: () => clock,
			fetcher: async () => {
				checks += 1;
				return "1";
			},
		});

		checker.start();

		fakeWindow.dispatch("focus");
		await flushMicrotasks();
		expect(checks).toBe(1);

		clock = defaultLifecycleMinIntervalMs - 1;
		fakeWindow.dispatch("online");
		await flushMicrotasks();
		expect(checks).toBe(1);

		clock = defaultLifecycleMinIntervalMs;
		fakeWindow.dispatch("online");
		await flushMicrotasks();
		expect(checks).toBe(2);

		checker.stop();
	});

	test("throttles lifecycle checks with minIntervalMs", async () => {
		const fakeWindow = new FakeWindow();
		let clock = 0;
		let checks = 0;
		const checker = createVersionChecker({
			currentVersion: "1",
			intervalMs: 0,
			checkImmediately: false,
			minIntervalMs: 1000,
			getWindow: () => fakeWindow as unknown as Window,
			now: () => clock,
			fetcher: async () => {
				checks += 1;
				return "1";
			},
		});

		checker.start();

		fakeWindow.dispatch("focus");
		await flushMicrotasks();
		expect(checks).toBe(1);

		clock = 500;
		fakeWindow.dispatch("online");
		await flushMicrotasks();
		expect(checks).toBe(1);

		clock = 1500;
		fakeWindow.dispatch("online");
		await flushMicrotasks();
		expect(checks).toBe(2);

		checker.stop();
	});

	test("pauses interval polling while hidden and resumes on visibility", async () => {
		vi.useFakeTimers();

		const fakeWindow = new FakeWindow();
		let checks = 0;
		const checker = createVersionChecker({
			currentVersion: "1",
			intervalMs: 1000,
			checkImmediately: false,
			minIntervalMs: 0,
			getWindow: () => fakeWindow as unknown as Window,
			fetcher: async () => {
				checks += 1;
				return "1";
			},
		});

		checker.start();
		await vi.advanceTimersByTimeAsync(1000);
		expect(checks).toBe(1);

		fakeWindow.document.visibilityState = "hidden";
		fakeWindow.document.dispatch("visibilitychange");
		await vi.advanceTimersByTimeAsync(3000);
		expect(checks).toBe(1);

		fakeWindow.document.visibilityState = "visible";
		fakeWindow.document.dispatch("visibilitychange");
		await flushMicrotasks();
		expect(checks).toBe(2);

		await vi.advanceTimersByTimeAsync(1000);
		expect(checks).toBe(3);

		checker.stop();
	});

	test("refetchOnWindowFocus: false — focus does not check, online still does", async () => {
		const fakeWindow = new FakeWindow();
		let checks = 0;
		const checker = createVersionChecker({
			currentVersion: "1",
			intervalMs: 0,
			checkImmediately: false,
			minIntervalMs: 0,
			refetchOnWindowFocus: false,
			getWindow: () => fakeWindow as unknown as Window,
			fetcher: async () => {
				checks += 1;
				return "1";
			},
		});

		checker.start();

		fakeWindow.dispatch("focus");
		await flushMicrotasks();
		expect(checks).toBe(0);

		fakeWindow.dispatch("online");
		await flushMicrotasks();
		expect(checks).toBe(1);

		checker.stop();
	});

	test("refetchOnReconnect: false — online does not check, focus still does", async () => {
		const fakeWindow = new FakeWindow();
		let checks = 0;
		const checker = createVersionChecker({
			currentVersion: "1",
			intervalMs: 0,
			checkImmediately: false,
			minIntervalMs: 0,
			refetchOnReconnect: false,
			getWindow: () => fakeWindow as unknown as Window,
			fetcher: async () => {
				checks += 1;
				return "1";
			},
		});

		checker.start();

		fakeWindow.dispatch("online");
		await flushMicrotasks();
		expect(checks).toBe(0);

		fakeWindow.dispatch("focus");
		await flushMicrotasks();
		expect(checks).toBe(1);

		checker.stop();
	});

	test("refetchOnVisibilityChange: false — still pauses while hidden, without a refetch on visible", async () => {
		vi.useFakeTimers();

		const fakeWindow = new FakeWindow();
		let checks = 0;
		const checker = createVersionChecker({
			currentVersion: "1",
			intervalMs: 1000,
			checkImmediately: false,
			minIntervalMs: 0,
			refetchOnVisibilityChange: false,
			getWindow: () => fakeWindow as unknown as Window,
			fetcher: async () => {
				checks += 1;
				return "1";
			},
		});

		checker.start();

		fakeWindow.document.visibilityState = "hidden";
		fakeWindow.document.dispatch("visibilitychange");
		await vi.advanceTimersByTimeAsync(3000);
		expect(checks).toBe(0);

		fakeWindow.document.visibilityState = "visible";
		fakeWindow.document.dispatch("visibilitychange");
		await flushMicrotasks();
		expect(checks).toBe(0);

		await vi.advanceTimersByTimeAsync(1000);
		expect(checks).toBe(1);

		checker.stop();
	});

	test("pauseWhenHidden: false — polling continues while hidden", async () => {
		vi.useFakeTimers();

		const fakeWindow = new FakeWindow();
		let checks = 0;
		const checker = createVersionChecker({
			currentVersion: "1",
			intervalMs: 1000,
			checkImmediately: false,
			minIntervalMs: 0,
			pauseWhenHidden: false,
			refetchOnVisibilityChange: false,
			getWindow: () => fakeWindow as unknown as Window,
			fetcher: async () => {
				checks += 1;
				return "1";
			},
		});

		checker.start();

		fakeWindow.document.visibilityState = "hidden";
		fakeWindow.document.dispatch("visibilitychange");
		await vi.advanceTimersByTimeAsync(2000);
		expect(checks).toBe(2);

		checker.stop();
	});

	test("start while hidden defers timer and initial check until document becomes visible", async () => {
		vi.useFakeTimers();

		const fakeWindow = new FakeWindow();
		fakeWindow.document.visibilityState = "hidden";

		let checks = 0;
		const checker = createVersionChecker({
			currentVersion: "1",
			intervalMs: 1000,
			minIntervalMs: 0,
			getWindow: () => fakeWindow as unknown as Window,
			fetcher: async () => {
				checks += 1;
				return "1";
			},
		});

		checker.start();

		await vi.advanceTimersByTimeAsync(3000);
		expect(checks).toBe(0);

		// With refetchOnVisibilityChange: false the deferred initial check waits for the first
		// interval tick instead; that is accepted behavior.
		fakeWindow.document.visibilityState = "visible";
		fakeWindow.document.dispatch("visibilitychange");
		await flushMicrotasks();
		expect(checks).toBe(1);

		await vi.advanceTimersByTimeAsync(1000);
		expect(checks).toBe(2);

		checker.stop();
	});

	test.each(["getWindow", "addEventListener"])("a start() that throws in %s leaves nothing behind", async (source) => {
		vi.useFakeTimers();

		const fakeWindow = new FakeWindow();
		const error = new Error("denied");
		let failing = true;
		if (source === "addEventListener") {
			// The document comes last, so the window listeners are already attached when this throws.
			vi.spyOn(fakeWindow.document, "addEventListener").mockImplementationOnce(() => {
				throw error;
			});
		}

		let checks = 0;
		const checker = createVersionChecker({
			currentVersion: "1",
			intervalMs: 1000,
			checkImmediately: false,
			minIntervalMs: 0,
			getWindow: () => {
				if (source === "getWindow" && failing) throw error;
				return fakeWindow as unknown as Window;
			},
			fetcher: async () => {
				checks += 1;
				return "1";
			},
		});

		expect(() => checker.start()).toThrow(error);
		expect.soft(checker.isRunning()).toBe(false);

		fakeWindow.dispatch("focus");
		await vi.advanceTimersByTimeAsync(1000);
		expect.soft(checks).toBe(0);

		failing = false;
		checks = 0;
		checker.start();
		await vi.advanceTimersByTimeAsync(1000);
		expect.soft(checker.isRunning()).toBe(true);
		expect.soft(checks).toBe(1);

		checker.stop();
	});

	test("a visibilitychange during start() leaves one timer and working listeners until stop()", () => {
		vi.useFakeTimers();

		const fakeWindow = new FakeWindow();
		const addEventListener = fakeWindow.document.addEventListener.bind(fakeWindow.document);
		vi.spyOn(fakeWindow.document, "addEventListener").mockImplementation((eventName, listener) => {
			addEventListener(eventName, listener);
			fakeWindow.document.dispatch(eventName);
		});
		let checks = 0;
		const checker = createVersionChecker({
			currentVersion: "1",
			intervalMs: 1000,
			checkImmediately: false,
			refetchOnVisibilityChange: false,
			getWindow: () => fakeWindow as unknown as Window,
			fetcher: async () => {
				checks += 1;
				return "1";
			},
		});

		checker.start();
		expect(vi.getTimerCount()).toBe(1);

		fakeWindow.dispatch("focus");
		expect(checks).toBe(1);

		checker.stop();
		expect(vi.getTimerCount()).toBe(0);
	});

	test("stop() from inside getWindow leaves the checker stopped with nothing attached", async () => {
		vi.useFakeTimers();

		const fakeWindow = new FakeWindow();
		let checks = 0;
		const checker = createVersionChecker({
			currentVersion: "1",
			intervalMs: 1000,
			minIntervalMs: 0,
			getWindow: () => {
				checker.stop();
				return fakeWindow as unknown as Window;
			},
			fetcher: async () => {
				checks += 1;
				return "1";
			},
		});

		checker.start();
		fakeWindow.dispatch("focus");
		await vi.advanceTimersByTimeAsync(1000);

		expect(checker.isRunning()).toBe(false);
		expect(checks).toBe(0);
	});

	test("stop() then start() from inside getWindow keeps the listeners of the inner start()", async () => {
		const fakeWindow = new FakeWindow();
		let restarted = false;
		let checks = 0;
		const checker = createVersionChecker({
			currentVersion: "1",
			intervalMs: 0,
			checkImmediately: false,
			minIntervalMs: 0,
			getWindow: () => {
				if (!restarted) {
					restarted = true;
					checker.stop();
					checker.start();
				}
				return fakeWindow as unknown as Window;
			},
			fetcher: async () => {
				checks += 1;
				return "1";
			},
		});

		checker.start();
		fakeWindow.dispatch("focus");
		await flushMicrotasks();
		fakeWindow.dispatch("online");
		expect(checks).toBe(2);

		checker.stop();
	});

	test("checkImmediately defaults to true and checkImmediately: false skips the initial check", async () => {
		let checks = 0;
		const fetcher = async (): Promise<string> => {
			checks += 1;
			return "1";
		};

		const withImmediate = createVersionChecker({
			currentVersion: "1",
			intervalMs: 0,
			fetcher,
		});
		withImmediate.start();
		await flushMicrotasks();
		expect(checks).toBe(1);
		withImmediate.stop();

		checks = 0;
		const withoutImmediate = createVersionChecker({
			currentVersion: "1",
			intervalMs: 0,
			checkImmediately: false,
			fetcher,
		});
		withoutImmediate.start();
		await flushMicrotasks();
		expect(checks).toBe(0);
		withoutImmediate.stop();
	});
});

describe("fetchJsonVersion", () => {
	test("throws VersionCheckError for non-2xx responses", async () => {
		const response = new Response("nope", { status: 500 });
		const fetchMock = vi.fn<typeof fetch>(async () => response);

		await expect(
			fetchJsonVersion({
				endpoint: "/version.json",
				signal: new AbortController().signal,
				fetch: fetchMock,
			}),
		).rejects.toBeInstanceOf(VersionCheckError);
		expect(fetchMock).toHaveBeenCalledWith("/version.json", {
			cache: "no-store",
			signal: expect.any(AbortSignal),
		});
	});

	test("parses the body and lets requestInit override cache but not signal", async () => {
		const fetchMock = vi.fn<typeof fetch>(async () => Response.json({ buildId: "b1" }));
		const { signal } = new AbortController();

		await expect(
			fetchJsonVersion({
				endpoint: "/version.json",
				signal,
				requestInit: { cache: "reload", headers: { "x-test": "1" }, signal: new AbortController().signal },
				fetch: fetchMock,
			}),
		).resolves.toEqual({ buildId: "b1" });
		const init = fetchMock.mock.calls[0]?.[1];
		expect(init).toMatchObject({ cache: "reload", headers: { "x-test": "1" } });
		expect(init?.signal).toBe(signal);
	});
});
