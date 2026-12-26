// Who is behind an OpenID Connect token (a JWT), for the tenants that name
// their readers and writers (tenants.json "read" and "write").
//
// Only the issuers in issuers.json are trusted, each with its own key set and
// its own way of naming the caller (a principal), by its kind:
//
//   github-actions  github:<owner>/<repo>/.github/workflows/<file>@<ref>
//                   the workflow a GitHub Actions job's run started from, at
//                   its ref, from its OIDC token (permissions: id-token:
//                   write): no other workflow of the repository is it
//                   and, for a job of a reusable workflow, also
//                   "<that> job=<owner>/<repo>/.github/workflows/<file>", naming
//                   the workflow whose job it is, at whatever ref it was called
//                   by: an entry written so lets that job alone in. It always
//                   names both, since anyone may call a public reusable workflow
//   kubernetes      k8s:<namespace>/<account>
//                   a pod on a cluster, from its projected service-account token
//   google          gcp:<account email>
//                   a Google service account, such as a Cloud Run service's,
//                   from an identity token its metadata server gives
//                   (format=full, so the token says its verified email)
//   keycloak        team:<role>, one for each storage role the person holds
//                   someone signed in to our sign-in with the issuer's client:
//                   an access token (never an ID token) of that client, with
//                   a verified email; its roles are its access claim's
//
// A file's "by" and a head's log name who it was: the principal, or a
// person's email, after the issuer's prefix.
// Each issuer's principals start with its prefix (github, k8s and gcp above).
// A token must be RS256, for issuers.json's audience, from a trusted issuer,
// signed by a key of that issuer's key set, and not expired or not yet
// valid (with LEEWAY seconds of clock skew). Anything else is refused.
//
// The k3s server's keys are pinned in k8s.json rather than fetched: its API
// isn't public. Its issuer name is k3s's default, which every cluster shares,
// so the pinned key is what makes a token a cluster's: with more than one
// cluster of that name, the token is the one's whose keys hold its key id. A
// new cluster (or a rotated service-account key) needs its keys updated, from
//   ssh root@sustenaut k3s kubectl get --raw /openid/v1/jwks

import K8S from "./k8s.json" with { type: "json" };
import CONFIG from "./issuers.json" with { type: "json" };

export const AUDIENCE = CONFIG.audience;
export const CLEANERS = CONFIG.clean;
const LEEWAY = 60;
const KEYS_FOR_MS = 10 * 60e3; // a key set is fetched again after this
const UNKNOWN_KID_EVERY_MS = 60e3; // and at most this often for a key it doesn't have
const TIMEOUT_MS = 10_000; // an issuer that hasn't answered by then counts as unreadable

// The file of the reusable workflow whose job asked, without the ref it was called by,
// which moves with every pin; null for a job of the run's own workflow. The caller's
// workflow, on its own reviewed ref, is what chose that ref.
function reusable(ref, caller) {
  if (typeof ref !== "string" || ref === caller) return null;
  const found = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/\.github\/workflows\/[A-Za-z0-9_.-]+)@[^@\s]+$/.exec(ref);
  return found ? found[1] : null;
}

// What each kind of issuer's tokens name their principal, after its prefix; null for
// a token that doesn't say who it is.
const KINDS = {
  "github-actions": (c) => {
    const { repository, ref, workflow_ref: workflow } = c;
    if (!repository || !ref || typeof workflow !== "string") return null;
    if (!workflow.startsWith(`${repository}/.github/workflows/`) || !workflow.endsWith(`@${ref}`)) return null;
    const job = reusable(c.job_workflow_ref, workflow);
    return job ? { by: workflow, roles: [workflow, `${workflow} job=${job}`] } : workflow;
  },
  kubernetes: (c) => {
    const k = c["kubernetes.io"] || {};
    const ns = k.namespace, sa = k.serviceaccount?.name;
    return ns && sa && c.sub === `system:serviceaccount:${ns}:${sa}` ? `${ns}/${sa}` : null;
  },
  // Any Google service account can ask for a token for this audience, so a principal is
  // only ever its own verified address, and the tenants' lists say which accounts are ours.
  google: (c) => (c.email_verified === true && /^[a-z0-9-]+@[a-z0-9-]+\.iam\.gserviceaccount\.com$/.test(c.email || "")
    ? c.email : null),
  // A person: what they may do is what their roles may. A role has no @, so it is never an email.
  keycloak: (c, { client }) => {
    if (c.typ !== "Bearer" || c.azp !== client || c.email_verified !== true || !/^[^\s@]+@[^\s@]+$/.test(c.email || "")) return null;
    const roles = Array.isArray(c.access) ? c.access.filter((r) => typeof r === "string" && /^[a-z][a-z0-9-]*$/.test(r)) : [];
    return { by: c.email, roles };
  },
};

const PINNED = { "k8s.json": { issuer: K8S.issuer, keys: K8S.jwks } };

/** The issuers as issuers.json has them, with the keys pinned beside it. */
export const ISSUERS = issuers(CONFIG.issuers);

/** A list of issuers, checked, its pinned keys filled in. Throws for one that names no
 * kind, prefix, or keys there are, or a prefix another kind or cluster has. */
export function issuers(list) {
  const owner = new Map(); // a prefix -> whose it is
  return list.map((entry) => {
    const found = { ...entry, ...(entry.pinned ? PINNED[entry.pinned] : {}) };
    if (!Object.hasOwn(KINDS, found.kind)) throw new Error(`issuers.json: no kind of issuer ${found.kind}`);
    if (!found.issuer || !found.prefix || !(found.jwks || found.keys)) throw new Error(`issuers.json: ${found.issuer ?? found.kind} needs an issuer, a prefix and keys`);
    if (found.kind === "keycloak" && !found.client) throw new Error(`issuers.json: ${found.issuer} needs the client its tokens are from`);
    // Two names of one fetched key set are one issuer's; two pinned sets are two clusters.
    const whose = found.jwks ?? found.keys;
    if (owner.has(found.prefix) && owner.get(found.prefix) !== whose) throw new Error(`issuers.json: two issuers have the prefix ${found.prefix}`);
    owner.set(found.prefix, whose);
    return found;
  });
}

// Whether a bearer token is a JWT rather than a GitHub token (ghp_, ghs_,
// github_pat_, gho_…), which never contain dots.
export const isJwt = (token) => /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token);

// Who the token's is, or a 401 error saying why it was refused: "by", their name in what is
// kept, and the principals they are, which a tenant's lists are matched against.
export async function verify(token, { issuers: trusted = ISSUERS, now = Date.now() } = {}) {
  const [h, p, s] = token.split(".");
  let header, claims;
  try {
    header = JSON.parse(text(b64url(h)));
    claims = JSON.parse(text(b64url(p)));
  } catch {
    throw unauthorized("not a token");
  }
  if (header.alg !== "RS256") throw unauthorized("tokens must be RS256");
  const named = trusted.filter((i) => i.issuer === claims.iss);
  const issuer = named.find((i) => i.keys?.keys?.some((k) => k.kid === header.kid)) ?? named[0];
  if (!issuer) throw unauthorized("an issuer this service doesn't trust");
  const key = issuer.keys ? await pinnedKey(issuer.keys, header.kid) : await keyFor(issuer.jwks, header.kid, now);
  const ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, b64url(s), new TextEncoder().encode(`${h}.${p}`));
  if (!ok) throw unauthorized("a bad signature");
  const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!audiences.includes(AUDIENCE)) throw unauthorized(`a token for another audience, not ${AUDIENCE}`);
  const seconds = now / 1000;
  if (typeof claims.exp !== "number" || claims.exp + LEEWAY < seconds) throw unauthorized("an expired token");
  if (typeof claims.nbf === "number" && claims.nbf - LEEWAY > seconds) throw unauthorized("a token not valid yet");
  const found = KINDS[issuer.kind](claims, issuer);
  if (!found) throw unauthorized("a token that doesn't say who it is");
  const { by, roles } = typeof found === "string" ? { by: found, roles: [found] } : found;
  return { by: `${issuer.prefix}:${by}`, principals: roles.map((r) => `${issuer.prefix}:${r}`) };
}

// Whether any of the principals is among a tenant's: each entry is one, word for word.
export function allowed(principals, list = []) {
  return principals.some((p) => list.includes(p));
}

// Key sets, kept per isolate.
const sets = new Map(); // jwks url -> { at, keys: Map(kid -> CryptoKey), tried }

async function keyFor(url, kid, now) {
  let set = sets.get(url);
  if (!set || now - set.at > KEYS_FOR_MS || (!set.keys.has(kid) && now - set.tried > UNKNOWN_KID_EVERY_MS)) {
    set = await fetchKeys(url, now, set);
    sets.set(url, set);
  }
  const key = set.keys.get(kid);
  if (!key) throw unauthorized("a key this service doesn't know");
  return key;
}

// A pinned key set, imported once.
const pinned = new WeakMap(); // jwks object -> Promise(Map(kid -> CryptoKey))

async function pinnedKey(jwks, kid) {
  if (!pinned.has(jwks)) pinned.set(jwks, importKeys(jwks.keys || []));
  const key = (await pinned.get(jwks)).get(kid);
  if (!key) throw unauthorized("a key this service doesn't know");
  return key;
}

async function fetchKeys(url, now, old) {
  const response = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) }).catch(() => null);
  if (!response?.ok) {
    if (old) return { ...old, tried: now };
    throw unauthorized("the issuer's keys can't be read now");
  }
  const { keys = [] } = await response.json();
  return { at: now, tried: now, keys: await importKeys(keys) };
}

async function importKeys(keys) {
  const imported = new Map();
  for (const jwk of keys) {
    if (jwk.kty !== "RSA" || (jwk.use && jwk.use !== "sig") || !jwk.kid) continue;
    const { kty, n, e } = jwk;
    imported.set(jwk.kid, await crypto.subtle.importKey("jwk", { kty, n, e, alg: "RS256", ext: true }, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]));
  }
  return imported;
}

// For the tests: forget the key sets.
export const forgetKeys = () => sets.clear();

function b64url(s) {
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

const text = (bytes) => new TextDecoder().decode(bytes);

function unauthorized(message) {
  const err = new Error(`refused: ${message}`);
  err.status = 401;
  return err;
}
