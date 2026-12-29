import { readFile, writeFile } from "node:fs/promises";

const bumps = {
	major: ({ major }) => ({ major: major + 1, minor: 0, patch: 0 }),
	minor: ({ major, minor }) => ({ major, minor: minor + 1, patch: 0 }),
	patch: ({ major, minor, patch }) => ({ major, minor, patch: patch + 1 }),
	prerelease: ({ major, minor, patch, prerelease }, tag) =>
		prerelease?.tag === tag
			? { major, minor, patch, prerelease: { tag, number: prerelease.number + 1 } }
			: { major, minor, patch: patch + 1, prerelease: { tag, number: 0 } },
};

const bump = process.argv[2];
const prereleaseTag = process.argv[3] || "alpha";

if (!Object.hasOwn(bumps, bump)) {
	console.error("Usage: node .github/scripts/version-packages.mjs <patch|minor|major|prerelease> [prerelease-tag]");
	process.exit(1);
}

const packageJsonPaths = [
	"package.json",
	"packages/core/package.json",
	"packages/react/package.json",
	"packages/next/package.json",
	"packages/vue/package.json",
	"packages/vite/package.json",
];

function parseVersion(version) {
	const match = /^(?<major>\d+)\.(?<minor>\d+)\.(?<patch>\d+)(?:-(?<tag>[0-9A-Za-z-]+)\.(?<number>\d+))?$/.exec(
		version,
	);

	if (match?.groups === undefined) {
		throw new Error(`Unsupported version: ${version}`);
	}

	const { major, minor, patch, tag, number } = match.groups;

	return {
		major: Number(major),
		minor: Number(minor),
		patch: Number(patch),
		prerelease: tag === undefined ? undefined : { tag, number: Number(number) },
	};
}

function formatVersion({ major, minor, patch, prerelease }) {
	const base = `${major}.${minor}.${patch}`;
	return prerelease === undefined ? base : `${base}-${prerelease.tag}.${prerelease.number}`;
}

const rootPackageJson = JSON.parse(await readFile("packages/core/package.json", "utf8"));
const nextVersion = formatVersion(bumps[bump](parseVersion(rootPackageJson.version), prereleaseTag));

for (const packageJsonPath of packageJsonPaths) {
	const packageJson = JSON.parse(await readFile(packageJsonPath, "utf8"));
	packageJson.version = nextVersion;
	await writeFile(packageJsonPath, `${JSON.stringify(packageJson, null, "\t")}\n`);
}

console.log(nextVersion);
