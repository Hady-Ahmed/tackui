/**
 * Bundle the mission worker for the production image (plan §8.6).
 *
 * The runner stage ships only Next.js's standalone output, which has no
 * `scripts/`, no `tsx`, and no TypeScript sources. This produces one CJS file
 * that the worker container runs with plain `node`.
 *
 * Local `@/...` imports are resolved and bundled; every real package import
 * stays external. For the production image, trace those runtime imports
 * independently of Next's web routes. The `@/` alias MUST resolve before esbuild's package-external check —
 * a `packages: "external"` setting alone would leave `@/lib/...` as a runtime
 * require of a directory that does not exist in the image.
 */
import { fileURLToPath } from "node:url";
import { copyFile, mkdir, rm } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { build } from "esbuild";

const root = fileURLToPath(new URL("..", import.meta.url));

await build({
  entryPoints: ["scripts/mission-worker.ts"],
  absWorkingDir: root,
  outfile: "dist/mission-worker.cjs",
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node24",
  tsconfig: "tsconfig.json",
  packages: "external",
  logLevel: "info",
  plugins: [
    {
      name: "bundle-local-alias",
      setup(builder) {
        builder.onResolve({ filter: /^@\// }, async (args) => {
          const result = await builder.resolve(`./${args.path.slice(2)}`, {
            resolveDir: root,
            kind: args.kind,
          });
          return result.errors.length > 0 ? { errors: result.errors } : result;
        });
      },
    },
  ],
});

if (process.argv.includes("--standalone")) {
  // Use the same file tracer Next uses for its standalone server. The web
  // trace cannot see the worker entry point or its Node-specific imports.
  const { default: { nodeFileTrace } } = await import("next/dist/compiled/@vercel/nft/index.js");
  const { fileList } = await nodeFileTrace([resolve(root, "dist/mission-worker.cjs")], { base: root });
  const output = resolve(root, "dist/worker-runtime");
  await rm(output, { recursive: true, force: true });
  for (const file of fileList) {
    if (!file.startsWith("node_modules/")) continue;
    const destination = resolve(output, file);
    await mkdir(dirname(destination), { recursive: true });
    await copyFile(resolve(root, file), destination);
  }
}
