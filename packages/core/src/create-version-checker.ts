import { isUpdateAvailable, type VersionComparator } from "./compare.js";
import { fetchJsonVersion, type VersionFetcher } from "./fetch-json-version.js";
import { defaultVersionEndpoint } from "./version-file.js";
import type { VersionPayload } from "./version-payload.js";

/**
 * Default polling interval in milliseconds.
 */
export const defaultPollIntervalMs = 30 * 60 * 1000;

/**
 * Default minimum interval between lifecycle-triggered checks in milliseconds.
 */
export const defaultLifecycleMinIntervalMs = 60 * 1000;

/**
 * Lifecycle status of a {@link VersionChecker}:
 *
 * - `idle` — created but not yet checked (or reset after stopping before any result).
 * - `checking` — a check is in flight.
 * - `current` — the latest check matched the current version.
 * - `update-available` — the latest check differs from the current version.
 * - `error` — the latest check threw; see {@link VersionCheckState.error}.
 */
export type VersionCheckStatus = "idle" | "checking" | "current" | "update-available" | "error";

interface VersionCheckStateFields {
	/**
	 * Current lifecycle status.
	 */
	readonly status: VersionCheckStatus;
	/**
	 * The version that rendered the current page.
	 */
	readonly currentVersion: VersionPayload;
	/**
	 * The most recent version returned by the fetcher, once a check has succeeded.
	 */
	readonly latestVersion?: VersionPayload | undefined;
	/**
	 * Whether {@link latestVersion} is considered an update over {@link currentVersion}.
	 */
	readonly updateAvailable: boolean;
	/**
	 * The error from the most recent failed check, when {@link status} is `"error"`.
	 */
	readonly error?: unknown;
	/**
	 * Epoch milliseconds of the last completed check (success or error).
	 */
	readonly lastCheckedAt?: number | undefined;
}

/** No check has succeeded yet. */
interface WithoutLatestVersion extends VersionCheckStateFields {
	readonly latestVersion?: undefined;
	readonly updateAvailable: false;
}

/** The result of the most recent successful check. */
interface WithLatestVersion<
	TLatest extends VersionPayload,
	TUpdateAvailable extends boolean,
> extends VersionCheckStateFields {
	readonly latestVersion: TLatest;
	readonly updateAvailable: TUpdateAvailable;
	readonly lastCheckedAt: number;
}

type LastResult<TLatest extends VersionPayload> =
	| WithoutLatestVersion
	| WithLatestVersion<TLatest, false>
	| WithLatestVersion<TLatest, true>;

type CheckingState<TLatest extends VersionPayload> = LastResult<TLatest> & {
	readonly status: "checking";
	readonly error?: undefined;
};

type SettledState<TLatest extends VersionPayload> =
	| (WithoutLatestVersion & { readonly status: "idle"; readonly error?: undefined })
	| (WithLatestVersion<TLatest, false> & { readonly status: "current"; readonly error?: undefined })
	| (WithLatestVersion<TLatest, true> & { readonly status: "update-available"; readonly error?: undefined })
	| (LastResult<TLatest> & { readonly status: "error"; readonly error: unknown; readonly lastCheckedAt: number });

/**
 * An immutable snapshot of a {@link VersionChecker}, delivered to {@link VersionCheckListener}s.
 *
 * Discriminated by `status`. While `"checking"` or after an `"error"`, `latestVersion` and
 * `updateAvailable` still describe the last successful check, if there was one.
 */
export type VersionCheckState<TLatest extends VersionPayload = VersionPayload> =
	| CheckingState<TLatest>
	| SettledState<TLatest>;

/** Pairs the state with the in-flight check's controller, which exists only while checking. */
type CheckPhase<TLatest extends VersionPayload> =
	| { readonly state: CheckingState<TLatest>; readonly controller: AbortController }
	| { readonly state: SettledState<TLatest>; readonly controller?: undefined };

/** The polling lifecycle, with the timer and browser listeners held in each phase. */
type PollingPhase =
	| { readonly status: "stopped" }
	/** `start()` is still attaching listeners and has not yet chosen between active and paused. */
	| { readonly status: "starting"; readonly listenerRemovers: ListenerRemovers }
	/** Running, and not waiting for a hidden document. */
	| {
			readonly status: "active";
			/** `undefined` only when `intervalMs` disables interval polling. */
			readonly timer: ReturnType<typeof setInterval> | undefined;
			readonly listenerRemovers: ListenerRemovers;
	  }
	/** Running, but waiting for the hidden document to become visible. */
	| { readonly status: "paused"; readonly listenerRemovers: ListenerRemovers };

type ListenerRemovers = readonly (() => void)[];

/**
 * Subscriber notified with a fresh {@link VersionCheckState} whenever it changes.
 */
export type VersionCheckListener<TLatest extends VersionPayload = VersionPayload> = (
	state: VersionCheckState<TLatest>,
) => void;

/**
 * Options for {@link createVersionChecker}.
 */
export interface VersionCheckOptions<TLatest extends VersionPayload = VersionPayload> {
	/**
	 * The version that rendered the current page. Compared against the fetched version to detect updates.
	 */
	readonly currentVersion: VersionPayload;
	/**
	 * Endpoint polled for the latest version.
	 *
	 * @defaultValue {@link defaultVersionEndpoint} (`"/version.json"`)
	 */
	readonly endpoint?: string | URL | undefined;
	/**
	 * Polling interval in milliseconds. Set to `0` to disable interval polling and rely only on
	 * lifecycle triggers and manual {@link VersionChecker.check} calls.
	 *
	 * @defaultValue {@link defaultPollIntervalMs} (30 minutes)
	 */
	readonly intervalMs?: number | undefined;
	/**
	 * Minimum time between checks triggered by lifecycle events (focus/online/visibility). Bursts of
	 * such events arriving within this window trigger only a single check. The in-flight guard
	 * prevents overlapping lifecycle checks regardless of this value.
	 *
	 * @defaultValue {@link defaultLifecycleMinIntervalMs} (1 minute)
	 */
	readonly minIntervalMs?: number | undefined;
	/**
	 * Custom fetcher for the latest version.
	 *
	 * @defaultValue {@link fetchJsonVersion}
	 */
	readonly fetcher?: VersionFetcher<TLatest> | undefined;
	/**
	 * Custom update policy. Return `true` when an update is available.
	 *
	 * @defaultValue Compares the resolved ids of the current and latest versions for inequality.
	 */
	readonly compare?: VersionComparator<TLatest> | undefined;
	/**
	 * Extra options merged into the fetch request. `signal` is always overridden; `cache` defaults to `"no-store"`.
	 */
	readonly requestInit?: RequestInit | undefined;
	/**
	 * Start polling as soon as the checker is created, instead of waiting for {@link VersionChecker.start}.
	 *
	 * @defaultValue `false`
	 */
	readonly autoStart?: boolean | undefined;
	/**
	 * Run a check immediately when the checker starts.
	 *
	 * @defaultValue `true`
	 */
	readonly checkImmediately?: boolean | undefined;
	/**
	 * Re-check when the window regains focus.
	 *
	 * @defaultValue `true`
	 */
	readonly refetchOnWindowFocus?: boolean | undefined;
	/**
	 * Re-check when the document becomes visible.
	 *
	 * @defaultValue `true`
	 */
	readonly refetchOnVisibilityChange?: boolean | undefined;
	/**
	 * Re-check when the browser comes back online.
	 *
	 * @defaultValue `true`
	 */
	readonly refetchOnReconnect?: boolean | undefined;
	/**
	 * Pause interval polling while the document is hidden, resuming (and checking) when it becomes visible.
	 *
	 * @defaultValue `true`
	 */
	readonly pauseWhenHidden?: boolean | undefined;
	/**
	 * `fetch` implementation to use.
	 *
	 * @defaultValue `globalThis.fetch`
	 */
	readonly fetch?: typeof fetch | undefined;
	/**
	 * Resolves the `Window` to attach lifecycle listeners to. Mainly for testing.
	 *
	 * @defaultValue The global `window` object, if present.
	 */
	readonly getWindow?: (() => Window | undefined) | undefined;
	/**
	 * Clock for {@link VersionCheckState.lastCheckedAt} and throttling. Mainly for testing.
	 *
	 * @defaultValue `Date.now`
	 */
	readonly now?: (() => number) | undefined;
}

/**
 * The {@link VersionCheckOptions} that only affect how a single check runs, so they can be replaced
 * on a live checker with {@link VersionChecker.setOptions}.
 */
export type VersionCheckLiveOptions<TLatest extends VersionPayload = VersionPayload> = Pick<
	VersionCheckOptions<TLatest>,
	"compare" | "fetch" | "fetcher" | "now" | "requestInit"
>;

/**
 * Controls a version-checking lifecycle. Created by {@link createVersionChecker}.
 */
export interface VersionChecker<TLatest extends VersionPayload = VersionPayload> {
	/**
	 * Start interval polling and attach browser lifecycle listeners. No-op if already running.
	 */
	start(): void;
	/**
	 * Stop polling, detach listeners, and abort any in-flight check.
	 */
	stop(): void;
	/**
	 * Run a check now, bypassing throttling. Resolves with the resulting state and never rejects.
	 */
	check(): Promise<VersionCheckState<TLatest>>;
	/**
	 * Subscribe to state changes. Returns a function that removes the listener.
	 */
	subscribe(listener: VersionCheckListener<TLatest>): () => void;
	/**
	 * Return the current state snapshot.
	 */
	getState(): VersionCheckState<TLatest>;
	/**
	 * Whether the checker is currently running.
	 */
	isRunning(): boolean;
	/**
	 * Replace the {@link VersionCheckLiveOptions} used by subsequent checks, without restarting.
	 * Omitted options revert to their defaults.
	 */
	setOptions(options: VersionCheckLiveOptions<TLatest>): void;
}

/**
 * Creates a headless version checker that polls an endpoint and reports when the deployed version
 * differs from the one that rendered the current page.
 *
 * The returned {@link VersionChecker} is inert until {@link VersionChecker.start} is called, unless
 * {@link VersionCheckOptions.autoStart} is set. Subscribe with {@link VersionChecker.subscribe} to
 * react to {@link VersionCheckState} changes.
 *
 * @example
 * ```ts
 * const checker = createVersionChecker({
 * 	currentVersion: window.__BUILD_ID__,
 * 	intervalMs: 30 * 60 * 1000,
 * });
 *
 * checker.subscribe((state) => {
 * 	if (state.updateAvailable) showRefreshBanner();
 * });
 *
 * checker.start();
 * ```
 */
export function createVersionChecker<TLatest extends VersionPayload = VersionPayload>(
	options: VersionCheckOptions<TLatest>,
): VersionChecker<TLatest> {
	const endpoint = options.endpoint ?? defaultVersionEndpoint;
	const intervalMs = options.intervalMs ?? defaultPollIntervalMs;
	const minIntervalMs = options.minIntervalMs ?? defaultLifecycleMinIntervalMs;
	const pauseWhenHidden = options.pauseWhenHidden !== false;
	const listeners = new Set<VersionCheckListener<TLatest>>();
	let liveOptions: VersionCheckLiveOptions<TLatest> = options;

	let polling: PollingPhase = { status: "stopped" };
	let lastCheckStartedAt: number | undefined;
	let phase: CheckPhase<TLatest> = {
		state: { status: "idle", currentVersion: options.currentVersion, updateAvailable: false },
	};

	function now(): number {
		return (liveOptions.now ?? Date.now)();
	}

	function emit(nextPhase: CheckPhase<TLatest>, replaced?: AbortController): void {
		phase = nextPhase;
		// Abort listeners may call back into the checker, so they must already see the new phase.
		replaced?.abort();

		for (const listener of listeners) {
			// Runs inside check()'s try: a throwing subscriber must neither stop delivery nor fail the check.
			try {
				listener(phase.state);
			} catch (error) {
				reportListenerError(error);
			}
		}
	}

	async function check(): Promise<VersionCheckState<TLatest>> {
		const controller = new AbortController();
		lastCheckStartedAt = now();
		emit({ state: { ...phase.state, status: "checking", error: undefined }, controller }, phase.controller);

		try {
			const { fetch, fetcher = fetchJsonVersion<TLatest>, requestInit } = liveOptions;
			const latestVersion = await fetcher({
				endpoint,
				signal: controller.signal,
				requestInit,
				fetch,
			});

			if (phase.controller !== controller) return phase.state;

			const updateAvailable = isUpdateAvailable(options.currentVersion, latestVersion, liveOptions.compare);

			const lastCheckedAt = now();

			// A custom compare or now may have called check() or stop().
			if (phase.controller !== controller) return phase.state;

			const checked = { ...phase.state, latestVersion, error: undefined, lastCheckedAt };
			emit({
				state: updateAvailable
					? { ...checked, status: "update-available", updateAvailable }
					: { ...checked, status: "current", updateAvailable },
			});
		} catch (error) {
			if (phase.controller !== controller) return phase.state;

			const lastCheckedAt = now();
			if (phase.controller !== controller) return phase.state;

			emit({ state: { ...phase.state, status: "error", error, lastCheckedAt } });
		}

		return phase.state;
	}

	function checkFromLifecycle(): void {
		// focus, online, and visibilitychange often fire together (e.g. resuming from sleep).
		if (phase.state.status === "checking") return;
		if (lastCheckStartedAt !== undefined && now() - lastCheckStartedAt < minIntervalMs) return;

		void check();
	}

	function activePolling(listenerRemovers: ListenerRemovers): PollingPhase {
		const timer = intervalMs > 0 ? setInterval(() => void check(), intervalMs) : undefined;
		return { status: "active", timer, listenerRemovers };
	}

	function addBrowserListeners(currentWindow: Window, listenerRemovers: (() => void)[]): void {
		function addEventListener(target: EventTarget, eventName: string, listener: EventListener): void {
			target.addEventListener(eventName, listener);
			listenerRemovers.push(() => target.removeEventListener(eventName, listener));
		}

		// A new function per start(), so that one start() cannot remove a listener attached by another.
		const refetch = (): void => checkFromLifecycle();

		if (options.refetchOnWindowFocus !== false) {
			addEventListener(currentWindow, "focus", refetch);
		}

		if (options.refetchOnReconnect !== false) {
			addEventListener(currentWindow, "online", refetch);
		}

		const refetchOnVisible = options.refetchOnVisibilityChange !== false;
		const currentDocument = currentWindow.document;

		if ((refetchOnVisible || pauseWhenHidden) && currentDocument !== undefined) {
			addEventListener(currentDocument, "visibilitychange", () => {
				if (currentDocument.visibilityState === "hidden") {
					if (pauseWhenHidden && polling.status === "active") {
						if (polling.timer !== undefined) clearInterval(polling.timer);
						polling = { status: "paused", listenerRemovers: polling.listenerRemovers };
					}
					return;
				}

				if (polling.status === "paused") polling = activePolling(polling.listenerRemovers);
				if (refetchOnVisible) checkFromLifecycle();
			});
		}
	}

	function start(): void {
		if (polling.status !== "stopped") return;

		const listenerRemovers: (() => void)[] = [];
		polling = { status: "starting", listenerRemovers };

		try {
			const currentWindow = options.getWindow?.() ?? getGlobalWindow();
			if (currentWindow !== undefined) addBrowserListeners(currentWindow, listenerRemovers);

			// A hidden tab defers the timer and the initial check until the visibilitychange listener runs.
			const startPaused = pauseWhenHidden && currentWindow?.document?.visibilityState === "hidden";

			// A custom window may have called stop(), and even start() again, from any call above.
			if (polling.status !== "starting") {
				for (const remove of listenerRemovers) remove();
				return;
			}

			polling = startPaused ? { status: "paused", listenerRemovers } : activePolling(listenerRemovers);
		} catch (error) {
			if (polling.status === "starting") polling = { status: "stopped" };
			for (const remove of listenerRemovers) remove();
			throw error;
		}

		if (polling.status === "active" && options.checkImmediately !== false) void check();
	}

	function stop(): void {
		if (polling.status !== "stopped") {
			const { listenerRemovers } = polling;
			if (polling.status === "active" && polling.timer !== undefined) clearInterval(polling.timer);
			polling = { status: "stopped" };
			for (const remove of listenerRemovers) remove();
		}

		if (phase.state.status === "checking") {
			emit({ state: withoutCheck(phase.state) }, phase.controller);
		}
	}

	function subscribe(listener: VersionCheckListener<TLatest>): () => void {
		listeners.add(listener);
		return () => {
			listeners.delete(listener);
		};
	}

	const checker: VersionChecker<TLatest> = {
		start,
		stop,
		check,
		subscribe,
		getState: () => phase.state,
		isRunning: () => polling.status !== "stopped",
		setOptions(nextOptions) {
			liveOptions = nextOptions;
		},
	};

	if (options.autoStart === true) {
		checker.start();
	}

	return checker;
}

/** The state to return to when a check is stopped before it settles. */
function withoutCheck<TLatest extends VersionPayload>(state: CheckingState<TLatest>): SettledState<TLatest>;
// Not generic: TypeScript only narrows by `latestVersion` when its type is concrete.
function withoutCheck(state: CheckingState<VersionPayload>): SettledState<VersionPayload> {
	if (state.latestVersion === undefined) return { ...state, status: "idle" };
	return state.updateAvailable ? { ...state, status: "update-available" } : { ...state, status: "current" };
}

function getGlobalWindow(): Window | undefined {
	return typeof window === "undefined" ? undefined : window;
}

function reportListenerError(error: unknown): void {
	if (typeof reportError === "function") {
		reportError(error);
	} else {
		console.error(error);
	}
}
