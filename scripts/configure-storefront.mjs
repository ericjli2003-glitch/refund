import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { transformSync } from "esbuild";

export function storefrontConfig(source) {
  // application_url is a top-level Shopify TOML setting. Restrict this reader to
  // a single quoted scalar; reject ambiguous input instead of guessing a host.
  const topLevel = source.split(/^\s*\[/m)[0];
  const values = [
    ...topLevel.matchAll(
      /^application_url\s*=\s*("[^"\n]*"|'[^'\n]*')\s*(?:#.*)?$/gm,
    ),
  ];
  if (values.length !== 1)
    throw new Error(
      "Expected one application_url in the Shopify app configuration.",
    );
  const value = values[0][1];
  const url = new URL(
    value.startsWith('"') ? JSON.parse(value) : value.slice(1, -1),
  );
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== "/"
  )
    throw new Error(
      "Storefront deployment requires an HTTPS application_url origin without credentials, a path, or query parameters.",
    );
  if (!/^[a-z0-9.:-]+$/i.test(url.host))
    throw new Error("Unsupported application host.");
  return `{% comment %}Generated from the selected Shopify app configuration. Run npm run storefront:configure; do not edit.{% endcomment %}\n{{- '${url.origin}' -}}\n`;
}

// Shopify checks uncompressed bytes, including the generated banner.
export function storefrontScript(source) {
  const { code } = transformSync(source, {
    banner: "// Generated from storefront/refund-site-tools.js by npm run storefront:configure",
    // Retain the two intentional empty-catch explanations in the built file.
    legalComments: "inline",
    minifyWhitespace: true,
    minifyIdentifiers: true,
  });
  const bytes = Buffer.byteLength(code);
  if (bytes > 10_000)
    throw new Error(
      `Storefront JavaScript exceeds Shopify's 10000 B limit (${bytes} B).`,
    );
  return code;
}

export async function configureStorefront(
  configPath = "shopify.app.toml",
  check = false,
) {
  const output =
    "extensions/refund-site-tools/snippets/refund-app-origin.liquid";
  const expected = storefrontConfig(await readFile(configPath, "utf8"));
  const asset = "extensions/refund-site-tools/assets/refund-site-tools.js";
  const script = storefrontScript(
    await readFile("storefront/refund-site-tools.js", "utf8"),
  );
  if (check) {
    if ((await readFile(asset, "utf8")) !== script)
      throw new Error(
        "Storefront JavaScript is stale. Run npm run storefront:configure.",
      );
    if ((await readFile(output, "utf8")) !== expected)
      throw new Error(
        "Storefront URLs do not match this Shopify app configuration. Run npm run storefront:configure.",
      );
  } else {
    await writeFile(output, expected);
    await writeFile(asset, script);
  }
}

if (import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const args = process.argv.slice(2);
  await configureStorefront(
    args.find((arg) => arg !== "--check"),
    args.includes("--check"),
  );
}
