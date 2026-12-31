import catalog from './endpoints.generated.json' with { type: 'json' };
import type { ServerConfig } from '../config.js';
import type { AuthScope, EndpointSpec, GeneratedCatalog, HttpMethod, Namespace } from './types.js';

const generated = catalog as GeneratedCatalog;

const ENDPOINTS: readonly EndpointSpec[] = Object.freeze(
  generated.endpoints as EndpointSpec[]
);

const BY_KEY = new Map<string, EndpointSpec>(
  ENDPOINTS.map((endpoint) => [endpoint.key, endpoint])
);

export interface EndpointAccess {
  /** Omitted for catalog-wide queries. An empty list exposes nothing. */
  authScopes?: readonly AuthScope[];
  /** When false, mutating endpoints are omitted. */
  includeMutating?: boolean;
}

export function discoveryAccess({ credentials, allowWrites }: Pick<ServerConfig, 'credentials' | 'allowWrites'>) {
  const scopes: AuthScope[] = ['organization', 'partner'];
  return { authScopes: scopes.filter((scope) => credentials[scope]), includeMutating: allowWrites };
}

export interface EndpointFilter extends EndpointAccess {
  namespace?: Namespace;
  group?: string;
  method?: HttpMethod;
  /** Words to look for; see `searchEndpoints`. Best match first. */
  search?: string;
}

/** Dropped from a search: they say nothing about the endpoint, and the short ones match inside other words. */
const STOP_WORDS = new Set([
  'a', 'an', 'the', 'to', 'of', 'for', 'from', 'in', 'on', 'by', 'with', 'and', 'or', 'all',
  'i', 'me', 'my', 'is', 'are', 'do', 'how', 'what', 'which'
]);

/** Verbs people use -> the verbs the catalog uses for the same action. */
const VERB_SYNONYMS = new Map([
  ['list', ['get']],
  ['show', ['get']],
  ['fetch', ['get']],
  ['find', ['get']],
  ['view', ['get']],
  ['add', ['create', 'claim']],
  ['create', ['add']],
  ['remove', ['delete', 'deactivate']],
  ['delete', ['remove', 'deactivate']],
  ['edit', ['update']],
  ['change', ['update']],
  ['modify', ['update']],
  ['resolve', ['close']],
  ['close', ['resolve']],
  ['reply', ['comment', 'message']],
  ['comment', ['reply', 'message']],
  ['message', ['reply', 'comment']]
]);

export function getEndpoint(key: string): EndpointSpec | undefined {
  return BY_KEY.get(key);
}

export function allEndpoints(): readonly EndpointSpec[] {
  return ENDPOINTS;
}

/** Count endpoints allowed by credentials and write policy. A boolean alone selects all scopes. */
export function usableEndpointCount(access: EndpointAccess | boolean): number {
  const { includeMutating, authScopes } = typeof access === 'boolean' ? { includeMutating: access } : access;
  return listEndpoints({ includeMutating, authScopes }).length;
}

export function listEndpoints(filter: EndpointFilter = {}): EndpointSpec[] {
  const search = filter.search?.trim().toLowerCase();
  const group = filter.group?.trim().toLowerCase();

  const endpoints = ENDPOINTS.filter((endpoint) => {
    if (filter.authScopes && !filter.authScopes.includes(endpoint.authScope)) return false;
    if (filter.namespace && endpoint.namespace !== filter.namespace) return false;
    if (group && endpoint.group.toLowerCase() !== group) return false;
    if (filter.method && endpoint.method !== filter.method) return false;
    if (filter.includeMutating === false && endpoint.mutating) return false;
    return true;
  });
  return search ? searchEndpoints(endpoints, search) : endpoints;
}

const nameOf = (endpoint: EndpointSpec): string =>
  `${endpoint.key} ${endpoint.title} ${endpoint.pathTemplate}`.toLowerCase();

const textOf = (endpoint: EndpointSpec): string =>
  `${nameOf(endpoint)} ${(endpoint.description ?? '').toLowerCase()}`;

const wordsOf = (text: string): string[] => text.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);

/**
 * Lets most singulars and plurals match each other: "devices" looks for "device", "statuses" for
 * "status", "history" also for "histories". Words under 4 characters are left as they are.
 */
const formsOf = (word: string): string[] => {
  if (word.length < 4) return [word];
  const base = word.replace(/(ies|y)$/, '');
  return base === word ? [word.replace(/(?<=s|x|z|ch|sh)es$|s$/, '')] : [`${base}y`, `${base}ies`];
};

/**
 * Endpoints whose key, title and path hold every word of the search (or a synonym), plus those
 * that hold the whole phrase anywhere. Descriptions are long and match common words, so their
 * separate words count only when that finds nothing. `search` is trimmed and lower-case.
 */
function searchEndpoints(endpoints: EndpointSpec[], search: string): EndpointSpec[] {
  const phraseMatches = endpoints.filter((endpoint) => textOf(endpoint).includes(search));
  const allWords = wordsOf(search);
  const contentWords = allWords.filter((word) => !STOP_WORDS.has(word));
  // Only stop words: nothing to look for word by word, but the phrase matches are still ranked.
  const words = contentWords.length ? contentWords : allWords;

  const alternatives = words.map((word) => [word, ...(VERB_SYNONYMS.get(word) ?? [])].flatMap(formsOf));
  const hasEveryWord = (text: string): boolean =>
    alternatives.every((forms) => forms.some((form) => text.includes(form)));

  const nameMatches = endpoints.filter((endpoint) => hasEveryWord(nameOf(endpoint)));
  const matches = new Set([...phraseMatches, ...nameMatches]);
  let found = phraseMatches;
  if (contentWords.length) {
    found = matches.size ? [...matches] : endpoints.filter((endpoint) => hasEveryWord(textOf(endpoint)));
  }

  // The endpoint named in full first, then every word in the title, then in the name; then more exact title words, shorter title, key.
  return found
    .map((endpoint) => {
      const titleWords = wordsOf(endpoint.title);
      return {
        endpoint,
        whole: [endpoint.key, endpoint.title, endpoint.pathTemplate].some((name) => name.toLowerCase() === search) ? 0 : 1,
        tier: hasEveryWord(endpoint.title.toLowerCase()) ? 0 : hasEveryWord(nameOf(endpoint)) ? 1 : 2,
        exact: words.filter((word) => titleWords.includes(word)).length
      };
    })
    .sort(
      (a, b) =>
        a.whole - b.whole ||
        a.tier - b.tier ||
        b.exact - a.exact ||
        a.endpoint.title.length - b.endpoint.title.length ||
        a.endpoint.key.localeCompare(b.endpoint.key)
    )
    .map(({ endpoint }) => endpoint);
}

/** Distinct `group` values, for discovery and error messages. */
export function listGroups(namespace?: Namespace, access: EndpointAccess = {}): string[] {
  const groups = new Set<string>();
  for (const endpoint of listEndpoints({ ...access, namespace })) {
    if (endpoint.group) groups.add(endpoint.group);
  }
  return [...groups].sort();
}

/**
 * Keys closest to `key` by simple token overlap — used to make an
 * unknown-endpoint error actionable. Pass the connection's access to exclude
 * unavailable scopes and writes the connection would refuse.
 */
export function suggestKeys(
  key: string,
  { limit = 5, ...access }: EndpointAccess & { limit?: number } = {}
): string[] {
  const needle = key.toLowerCase();
  const tokens = needle.split('.').filter(Boolean);

  return listEndpoints(access).map((endpoint) => {
    const candidate = endpoint.key.toLowerCase();
    let score = 0;
    if (candidate.includes(needle)) score += 10;
    for (const token of tokens) {
      if (token.length > 2 && candidate.includes(token)) score += 1;
    }
    return { key: endpoint.key, score };
  })
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score || a.key.localeCompare(b.key))
    .slice(0, limit)
    .map((entry) => entry.key);
}
