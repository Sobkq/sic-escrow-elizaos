export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Env names whose values are secrets: a private key, API key, token, seed or password.
 * `AUTH` counts only as a name segment, so `GIT_AUTHOR_NAME` (or `GIT_AUTHOR_EMAIL`)
 * is not mistaken for a credential; `AUTHORIZATION` stays covered on its own.
 */
const SECRET_ENV_NAME = /(?:PRIVATE|SECRET|SEED|MNEMONIC|PASSWORD|PASSPHRASE|API_?KEY|ACCESS_?KEY|(?<![A-Z])AUTH(?![A-Z])|AUTHORIZATION|TOKEN)/i;
/** Names ending like this are secret whatever the value length (a short SIC_API_KEY is still a key). */
const SECRET_ENV_SUFFIX = /(?:_KEY|_TOKEN|_SECRET|_PRIVATE_KEY)$/i;
/** Env names whose value is an endpoint URL; its path, query or userinfo often carries a credential. */
const ENDPOINT_ENV_NAME = /(?:URL|URI|RPC|ENDPOINT|PROVIDER|PROXY)/i;
const HEX_32_BYTES = /^(?:0[xX])?[0-9a-fA-F]{64}$/;
const URL_SCHEME = /^[a-z][a-z0-9+.-]*:\/\//i;
const ENDPOINT_PROTOCOLS = new Set(["http:", "https:", "ws:", "wss:", "socks:", "socks4:", "socks4a:", "socks5:", "socks5h:"]);
/** Below this length a secret is only redacted as a whole token: a bare substring match would mangle every word. */
const SHORT_SECRET_LENGTH = 8;
/**
 * One-character values are never treated as secrets: they carry no real
 * entropy, and whole-token matching would still mangle every standalone
 * letter (JSON keys, words) for no security gain. The boundary is deliberate
 * and pinned by a test.
 */
const MIN_SECRET_LENGTH = 2;

/**
 * Keeps only the origin of an endpoint URL: the host stays for diagnosis, while
 * path, query and credentials are dropped because they often embed an API key
 * (`/v2/<key>`, `?api_key=<key>`). Values without a scheme, or with nothing
 * beyond the origin, pass through unchanged.
 */
export function redactEndpointUrl(value: string): string {
  const trimmed = value.trim();
  if (!URL_SCHEME.test(trimmed)) return value;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return value;
  }
  if (!ENDPOINT_PROTOCOLS.has(url.protocol)) return value;
  const beyondOrigin =
    url.username !== "" || url.password !== "" || (url.pathname !== "" && url.pathname !== "/") || url.search !== "" || url.hash !== "";
  // `url.origin` is "null" for non-special schemes (socks proxies): keep the host explicitly.
  return beyondOrigin ? `${url.protocol}//${url.host}/[redacted]` : value;
}

function secretEnvValues(env: NodeJS.ProcessEnv): string[] {
  const values = new Set<string>();
  for (const [name, value] of Object.entries(env)) {
    if (!value) continue;
    const trimmed = value.trim();
    if (trimmed.length < MIN_SECRET_LENGTH) continue;
    const named = SECRET_ENV_SUFFIX.test(name) || (trimmed.length >= SHORT_SECRET_LENGTH && SECRET_ENV_NAME.test(name));
    if (named || HEX_32_BYTES.test(trimmed)) values.add(trimmed);
  }
  return [...values];
}

/**
 * Every form a value can take in text: as-is, without the 0x prefix, and
 * URL-decoded/encoded both ways, so a token that was percent-encoded (or
 * decoded) on its way into a log line is still matched.
 */
function matchVariants(value: string): string[] {
  const variants = new Set<string>();
  const add = (candidate: string): void => {
    if (candidate.length >= MIN_SECRET_LENGTH) variants.add(candidate);
  };
  for (const base of [value.trim(), value.trim().replace(/^0x/i, "")]) {
    if (!base) continue;
    add(base);
    try {
      add(decodeURIComponent(base));
    } catch {
      // not URL-encoded
    }
    add(encodeURIComponent(base));
    add(encodeURI(base));
  }
  return [...variants];
}

/**
 * The key-carrying parts of an endpoint URL (path segments, query values,
 * userinfo) as standalone secrets, so a token that appears re-encoded in text is
 * still matched even when the surrounding URL is not byte-identical.
 */
function endpointSecretValues(env: NodeJS.ProcessEnv): string[] {
  const values: string[] = [];
  for (const [name, value] of Object.entries(env)) {
    if (!value || !ENDPOINT_ENV_NAME.test(name)) continue;
    const trimmed = value.trim();
    if (!URL_SCHEME.test(trimmed)) continue;
    let url: URL;
    try {
      url = new URL(trimmed);
    } catch {
      continue;
    }
    if (!ENDPOINT_PROTOCOLS.has(url.protocol)) continue;
    const parts = [...url.pathname.split("/"), ...url.searchParams.values()];
    if (url.username) parts.push(url.username);
    if (url.password) parts.push(url.password);
    for (const part of parts) if (part.length >= SHORT_SECRET_LENGTH) values.push(part);
  }
  return values;
}

/** Endpoint env values mapped to their origin-only form (SIC_RPC_URL -> https://host/[redacted]). */
function endpointEnvReplacements(env: NodeJS.ProcessEnv): [string, string][] {
  const replacements: [string, string][] = [];
  for (const [name, value] of Object.entries(env)) {
    if (!value || !ENDPOINT_ENV_NAME.test(name)) continue;
    const original = value.trim();
    const redacted = redactEndpointUrl(original);
    if (redacted === original) continue;
    for (const variant of matchVariants(original)) replacements.push([variant, redacted]);
  }
  // Longest first: a shorter variant must not cut a longer one into an unmatched remainder.
  return replacements.sort(([a], [b]) => b.length - a.length);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Replaces one secret variant; a short variant only as a whole token so words are not mangled. */
function redactVariant(text: string, variant: string): string {
  const escaped = escapeRegExp(variant);
  const pattern =
    variant.length >= SHORT_SECRET_LENGTH
      ? `(?:0x)?${escaped}`
      : `(?<![A-Za-z0-9])(?:0x)?${escaped}(?![A-Za-z0-9])`;
  return text.replace(new RegExp(pattern, "gi"), "[redacted]");
}

/**
 * Hides secret env values (private keys, API keys, tokens...) wherever they
 * appear, with or without the 0x prefix and in any case, including their
 * URL-encoded and URL-decoded forms. Endpoint URLs keep their host but lose
 * path/query (an RPC URL often embeds an API key). Public values (task hashes,
 * addresses) are left readable unless they equal a secret.
 */
export function redactEnvValues(text: string, env: NodeJS.ProcessEnv = process.env): string {
  let out = text;
  for (const [original, redacted] of endpointEnvReplacements(env)) {
    out = out.split(original).join(redacted);
  }
  const secrets = [...secretEnvValues(env), ...endpointSecretValues(env)]
    .flatMap((secret) => matchVariants(secret))
    .sort((a, b) => b.length - a.length);
  for (const variant of new Set(secrets)) {
    out = redactVariant(out, variant);
  }
  return out;
}
