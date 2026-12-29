/**
 * @vitest-environment happy-dom
 */

import { act, render, renderHook } from "@testing-library/react";
import { startTransition, use, useEffect, useLayoutEffect } from "react";
import { afterEach, describe, expect, test, vi } from "vitest";
import { useVersionCheck } from "../src/index.js";

async function flushChecks(): Promise<void> {
	await act(async () => {});
}

describe("useVersionCheck (react)", () => {
	test("uses the latest fetch, requestInit, compare and now without restarting the checker", async () => {
		const calls: { readonly version: string; readonly headers: HeadersInit | undefined }[] = [];

		const { result, rerender, unmount } = renderHook(
			({ version }: { readonly version: string }) =>
				useVersionCheck({
					currentVersion: "1",
					intervalMs: 0,
					requestInit: { headers: { "x-version": version } },
					fetch: async (_input, init) => {
						calls.push({ version, headers: init?.headers });
						return Response.json("1");
					},
					compare: () => version === "second",
					now: () => (version === "first" ? 1 : 2),
				}),
			{ initialProps: { version: "first" } },
		);
		await flushChecks();
		expect(result.current).toMatchObject({ status: "current", lastCheckedAt: 1 });

		rerender({ version: "second" });
		await flushChecks();
		expect(calls).toHaveLength(1);

		await act(() => result.current.check());

		expect(calls).toEqual([
			{ version: "first", headers: { "x-version": "first" } },
			{ version: "second", headers: { "x-version": "second" } },
		]);
		expect(result.current).toMatchObject({ status: "update-available", updateAvailable: true, lastCheckedAt: 2 });

		unmount();
	});

	test("restarts the checker when a lifecycle option changes and stops it on unmount", async () => {
		const endpoints: string[] = [];

		const { rerender, unmount } = renderHook(
			({ endpoint }: { readonly endpoint: string }) =>
				useVersionCheck({
					currentVersion: "1",
					endpoint,
					intervalMs: 0,
					minIntervalMs: 0,
					fetcher: async (context) => {
						endpoints.push(String(context.endpoint));
						return "1";
					},
				}),
			{ initialProps: { endpoint: "/version-a.json" } },
		);
		await flushChecks();

		rerender({ endpoint: "/version-b.json" });
		await flushChecks();
		expect(endpoints).toEqual(["/version-a.json", "/version-b.json"]);

		window.dispatchEvent(new Event("focus"));
		await flushChecks();
		expect(endpoints).toEqual(["/version-a.json", "/version-b.json", "/version-b.json"]);

		unmount();
		window.dispatchEvent(new Event("focus"));
		await flushChecks();
		expect(endpoints).toHaveLength(3);
	});

	test("does not use the options of a render that never commits", async () => {
		const calls: string[] = [];
		const pending = new Promise<never>(() => {});

		const { result, rerender, unmount } = renderHook(
			({ version }: { readonly version: string }) => {
				const versionCheck = useVersionCheck({
					currentVersion: "1",
					intervalMs: 0,
					checkImmediately: false,
					fetcher: async () => {
						calls.push(version);
						return "1";
					},
				});
				if (version === "suspended") use(pending);
				return versionCheck;
			},
			{ initialProps: { version: "committed" } },
		);

		await act(async () => startTransition(() => rerender({ version: "suspended" })));
		await act(() => result.current.check());
		expect(calls).toEqual(["committed"]);

		unmount();
	});

	describe.each([
		["useLayoutEffect", useLayoutEffect],
		["useEffect", useEffect],
	])("check() called from a child's %s", (_name, useChildEffect) => {
		interface Props {
			readonly fetcherName: string;
			readonly endpoint: string;
		}

		const calls: string[] = [];

		function Child({ check, fetcherName }: { readonly check: () => Promise<unknown>; readonly fetcherName: string }) {
			useChildEffect(() => {
				void check();
			}, [check, fetcherName]);
			return null;
		}

		function Parent({ fetcherName, endpoint }: Props) {
			const { check } = useVersionCheck({
				currentVersion: "1",
				endpoint,
				intervalMs: 0,
				checkImmediately: false,
				fetcher: async (context) => {
					calls.push(`${fetcherName} ${String(context.endpoint)}`);
					return "1";
				},
			});
			return <Child check={check} fetcherName={fetcherName} />;
		}

		async function callsAfter(...renders: readonly [Props, ...Props[]]): Promise<readonly string[]> {
			vi.stubGlobal("fetch", async (input: string) => {
				calls.push(`global fetch ${input}`);
				return Response.json("1");
			});

			const [first, ...rest] = renders;
			calls.length = 0;
			const { rerender, unmount } = render(<Parent {...first} />);
			await flushChecks();

			for (const props of rest) {
				calls.length = 0;
				rerender(<Parent {...props} />);
				await flushChecks();
			}

			unmount();
			return calls;
		}

		afterEach(() => {
			vi.unstubAllGlobals();
		});

		test("uses the caller's fetcher on first mount", async () => {
			await expect(callsAfter({ fetcherName: "first", endpoint: "/a.json" })).resolves.toEqual(["first /a.json"]);
		});

		test("uses the new fetcher after a rerender that replaces it", async () => {
			await expect(
				callsAfter({ fetcherName: "first", endpoint: "/a.json" }, { fetcherName: "second", endpoint: "/a.json" }),
			).resolves.toEqual(["second /a.json"]);
		});

		test("uses the caller's fetcher after a lifecycle option recreates the checker", async () => {
			await expect(
				callsAfter({ fetcherName: "first", endpoint: "/a.json" }, { fetcherName: "first", endpoint: "/b.json" }),
			).resolves.toEqual(["first /b.json"]);
		});
	});
});
