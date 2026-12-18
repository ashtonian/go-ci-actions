// Whether an npm registry holds a package version, as check-published.mjs
// asks it of the release tagged at a push's commit.

export const PUBLIC_REGISTRY = 'https://registry.npmjs.org/';

const REQUEST_TIMEOUT_MS = 30_000;

// registryHasVersion reads npm's version document, the registry's record of
// one version (GET <registry>/<name>/<version>): true when the registry holds
// name@version, whatever published it, and false for a 404. Any other answer,
// or a document for another package or version, throws. registry is the URL
// the document's path is added to, with or without its trailing slash: new URL
// would replace the last segment of one without it.
export async function registryHasVersion({ name, version }, { registry = PUBLIC_REGISTRY, fetchImpl = fetch } = {}) {
  const base = registry.endsWith('/') ? registry : `${registry}/`;
  const url = new URL(`${encodeURIComponent(name)}/${encodeURIComponent(version)}`, base).href;
  const response = await fetchImpl(url, {
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (response.status === 404) {
    await response.body?.cancel();
    return false;
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`registry returned HTTP ${response.status} for ${url}`);
  }
  const published = await response.json();
  if (published.name !== name || published.version !== version) {
    throw new Error(`registry answered ${url} with ${published.name}@${published.version}`);
  }
  return true;
}
