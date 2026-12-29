// storage.sustenaut.eu: photos and other files for the sites that use it, kept in an R2 bucket and served from Cloudflare Pages Functions
// (functions/[[path]].js), so none of them lives in a site's git
// repository or in its Pages deployment.
//
// Each site is a tenant (tenants.json), with its own part of the bucket. Every route
// is here, as openapi.json names it, and tests/openapi.test.js holds the two to each
// other and to the code:
//
//   GET,HEAD /{tenant}/p/{id}/{size}         a photo ({size} is <width>.<jpg|webp>),
//                                            cached for good: ids are content
//                                            hashes, so a photo never changes
//   POST /{tenant}/upload                    a photo from the tenant's editor
//   GET,HEAD /{tenant}/f/{id}/{name}         a file, cached for good: the id is its
//                                            content's SHA-256
//   POST /{tenant}/files                     a file, for tenants whose tenants.json
//                                            entry has "files"
//   DELETE /{tenant}/f/{id}/{name}           a private tenant's file, for its
//                                            "delete" list; never a kept one
//   GET,HEAD /{tenant}/head/{name}           the file a named head points at, for
//                                            tenants with "heads"
//   PUT /{tenant}/head/{name}                move the head to a stored file
//   GET /{tenant}/head/{name}/log            where the head has pointed
//   PUT,GET,HEAD,DELETE /{tenant}/inbox/{path}
//   PUT,GET,HEAD,DELETE /{tenant}/rejected/{path}
//   PUT,GET,HEAD,DELETE /{tenant}/batches/{name}
//                                            a file in a buffer, for tenants with
//                                            "inbox"; deleting is for the "delete"
//                                            list ({path} may hold folders)
//   GET /{tenant}/list                       a private tenant's files (?prefix=f/),
//                                            with "files", or its buffer's
//                                            (?prefix=inbox/ and so on), name order,
//                                            a page at a time
//   GET,HEAD /{tenant}/{hostname}/{namespace}/{type}/{index}
//                                            Terraform's provider network mirror
//                                            ({index} is index.json or
//                                            <version>.json), for tenants with
//                                            "providers"
//   GET,HEAD /{tenant}/simple/{project}/     a Python package's files, as a
//                                            simple repository index (PEP 503),
//                                            for tenants with "simple"
//   POST /_clean                             the nightly clean-up
//
// An upload is the sizes the editor made in the browser (multipart fields
// named "<width>.<jpg|webp>"), sent with the editor's GitHub token: they
// are stored only if that token may push to the tenant's repository. The
// answer is the photo's description, which the site keeps in its content.
//
// A file is one multipart field "file" (with optional "name", "label",
// "subject" and "kept"), of a type the tenant allows (checked by extension and, where the
// format has one, its magic bytes). A service may upload with its GitHub
// App's installation token instead of a person's token; the file is then
// recorded as uploaded by the app.
//
// The clean-up deletes a tenant's photos and files that its site no longer
// uses (its in_use list) once they are GRACE_DAYS old, so a photo waiting in an open
// pull request survives. .github/workflows/clean.yml calls it nightly, with its
// OpenID Connect token: only the principals in issuers.json's "clean" may. It only
// does what the sites' own public lists say, and runs at most once in
// CLEAN_EVERY_HOURS however often it is called. Kept
// files (client documents that went out) are never deleted, a tenant
// whose list has no "files" key never has files deleted, and a tenant
// without an in_use list has nothing deleted.
//
// A private tenant is different: nothing in it is public,
// and its readers may list its files: each one's id, name, size, when it was
// uploaded and what its upload said (label, kept, by, for, subject), so a site
// can find the files about one subject, such as a card. A public tenant is never
// listed.
// Reading needs an OpenID Connect token (src/jwt.js) whose principal is in
// its "read" or "write" list, writing one in its "write" list; GitHub tokens
// are never taken (a person uses their team sign-in token). Its files are never cached,
// at Cloudflare or in a browser, and never cleaned, except the file types it
// lists in "public_types", which anyone may read and which are cached like a
// public tenant's. A public tenant with a "write" list takes such tokens
// for uploads too, and, with a "repository", a GitHub token that may push to it.
//
// A named head is a name for "the latest" of something in a private tenant
// with "heads": true: the only thing here that changes, so a move says which
// file it replaces (If-Match) and loses to any other move made since. Moving
// first writes the head's current place to its log, so a move that fails
// leaves a true entry behind, and none is ever missing.
//
// Every call out (GitHub, a site's in_use list, an issuer's keys) gives up
// after TIMEOUT_MS. GitHub not answering in time, or failing, is a 503, not a
// refusal. The calls to GitHub go through integrations' Caller as
// github.repo-ops check-push, a call a person waits on (class H: 10 s, one try),
// and each leaves a record in this service's own call-log buffer, the private
// tenant calls-storage. The records go, after the answer (waitUntil), to
// integrations' call-log Durable Object (the CALL_LOG binding), which keeps them
// durably and writes the file every two minutes, even an idle one, so none waits
// in this Worker's memory and a quiet storage still reports. A
// yes from GitHub for a token and repository is kept for ALLOWED_FOR_MS (in
// memory, by the SHA-256 of the token and repository, never the token
// itself), so a person's upload of many photos asks GitHub once; a revoked
// push permission therefore lasts up to that much longer. A no, or an error,
// is never kept.

// A buffer is a private tenant with "inbox": true: files waiting for a job to take
// them and delete them, in folders it can list. Unlike everything else here a file
// in it is named by its sender and goes away, so a file's place says what it is:
// inbox/ and rejected/ hold Avro, batches/ holds json. Sending the same name again
// replaces the file, which is how a sender retries, as its name holds a hash of it.
// Deleting takes a place on the tenant's "delete" list, not just its "write" list.
// Once a file is taken into a buffer's inbox/, the ingest pod is told of it, after the
// answer and without a call record (notify.js), so it reads that file without listing.

import { Caller, CallLogSink, Unavailable } from "@sustenaut/integrations/caller.js";
import { CLEANERS, isJwt, verify, allowed } from "./jwt.js";
import { notify } from "./notify.js";
import TENANTS from "../tenants.json" with { type: "json" };

export const WIDTHS = [480, 960, 1600];
const FORMATS = { jpg: "image/jpeg", webp: "image/webp" };
const MAX_BYTES = 3 * 1024 * 1024;
const GRACE_DAYS = 30;
const CLEAN_EVERY_HOURS = 20;
const LAST_CLEAN = "_clean/last";
// A file's name. A wheel's holds all its platform tags and passes 120 characters
// (PyPI takes it), so a file's may be as long as a filesystem takes: 255.
const NAME_MAX = 255;
const FILE_NAME = `[A-Za-z0-9][A-Za-z0-9._-]{0,${NAME_MAX - 1}}`;
const WHOLE_FILE_NAME = new RegExp(`^${FILE_NAME}$`);
const PHOTO = /^\/([a-z0-9-]+)\/p\/([0-9a-f]{16})\/(\d+)\.(jpg|webp)$/;
const FILE = new RegExp(`^/([a-z0-9-]+)/f/([0-9a-f]{64})/(${FILE_NAME})$`);
const FILE_MAX_BYTES = 25 * 1024 * 1024; // when the tenant names none; Pages takes 100 MB a request
const LABEL_CHARS = 200;
const HEAD = /^\/([a-z0-9-]+)\/head\/([a-z0-9][a-z0-9._-]{0,63})(\/log)?$/;
const HASH = /^[0-9a-f]{64}$/;
const BUFFER = /^\/([a-z0-9-]+)\/((inbox|rejected)\/(?:[A-Za-z0-9][A-Za-z0-9._-]{0,63}\/){0,5}[A-Za-z0-9][A-Za-z0-9._-]{0,119}\.avro|batches\/[A-Za-z0-9][A-Za-z0-9._-]{0,119}\.json)$/;
const BUFFER_PREFIX = /^(inbox|batches|rejected)\/(?:[A-Za-z0-9][A-Za-z0-9._-]*\/)*(?:[A-Za-z0-9][A-Za-z0-9._-]*)?$/;
const FILE_PREFIX = /^f\/(?:[0-9a-f]{0,63}|[0-9a-f]{64}(?:\/[A-Za-z0-9._-]{0,255})?)$/;
const BUFFER_MAX_BYTES = 50 * 1024 * 1024;
const LIST_LIMIT = 1000;
// Terraform's provider network mirror protocol, for a tenant with "providers":
// GET /<tenant>/<hostname>/<namespace>/<type>/index.json and .../<version>.json.
const PROVIDER_INDEX = /^\/([a-z0-9-]+)\/((?:[a-z0-9-]+\.)+[a-z]{2,})\/([a-z0-9-]{1,64})\/([a-z0-9-]{1,64})\/(index|\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]{1,32})?)\.json$/;
const PROVIDER_SUBJECT = /^((?:[a-z0-9-]+\.)+[a-z]{2,})\/([a-z0-9-]{1,64})\/([a-z0-9-]{1,64})$/;
const PROVIDER_ARCHIVE = /^terraform-provider-([a-z0-9-]{1,64})_(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]{1,32})?)_([a-z0-9]{1,16})_([a-z0-9]{1,16})\.zip$/;
const PROVIDER_INDEX_SECONDS = 300;
// A simple repository index (PEP 503) of a tenant with "simple": GET /<tenant>/simple/<project>/.
const SIMPLE = /^\/([a-z0-9-]+)\/simple\/([A-Za-z0-9._-]{1,100})\/$/;
const PROJECT = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const normalize = (name) => name.toLowerCase().replace(/[-_.]+/g, "-");
const TIMEOUT_MS = 10_000;
const ALLOWED_FOR_MS = 60e3;
const ALLOWED_MAX = 1000;

// This service's calls and their records, sent to the request at hand's CALL_LOG
// binding, as a Worker's bindings come with each request; and the request's notices to
// the ingest pod, sent with them after the answer.
const current = { env: null, notices: [] };
export const callLog = {
  sink: new CallLogSink({ sender: "storage", namespace: () => current.env.CALL_LOG }),
};
callLog.caller = new Caller("storage", "worker", { sink: callLog.sink });

// The yeses GitHub gave, by sha256(token, repository): { login, app, until }.
// now is the clock, which the tests set.
export const allowedCache = { now: () => Date.now(), entries: new Map() };

// The file types a tenant may allow: Content-Type, whether a browser shows
// it inline, and a check of its first bytes.
const ascii = (b, at, text) => String.fromCharCode(...b.slice(at, at + text.length)) === text;
const isZip = (b) => ascii(b, 0, "PK\x03\x04"); // docx, pptx, xlsx and whl are zip archives, as zip is
const isText = (b) => !b.slice(0, 4096).includes(0);
export const FILE_TYPES = {
  pdf: { type: "application/pdf", inline: true, check: (b) => ascii(b, 0, "%PDF-") },
  png: { type: "image/png", inline: true, check: (b) => ascii(b, 0, "\x89PNG\r\n\x1a\n") },
  jpg: { type: "image/jpeg", inline: true, check: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  jpeg: { type: "image/jpeg", inline: true, check: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  webp: { type: "image/webp", inline: true, check: (b) => ascii(b, 0, "RIFF") && ascii(b, 8, "WEBP") },
  gif: { type: "image/gif", inline: true, check: (b) => ascii(b, 0, "GIF8") },
  svg: { type: "image/svg+xml", inline: true, check: (b) => isText(b) && /<svg[\s>]/i.test(new TextDecoder().decode(b.slice(0, 4096))) },
  csv: { type: "text/csv; charset=utf-8", inline: false, check: isText },
  txt: { type: "text/plain; charset=utf-8", inline: true, check: isText },
  docx: { type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", inline: false, check: isZip },
  pptx: { type: "application/vnd.openxmlformats-officedocument.presentationml.presentation", inline: false, check: isZip },
  xlsx: { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", inline: false, check: isZip },
  // A publet object: its id is already its content's SHA-256, so the check is only that it is one, a CBOR map.
  cbor: { type: "application/cbor", inline: false, check: (b) => b.length > 0 && b[0] >= 0xa0 && b[0] <= 0xbf },
  json: { type: "application/json", inline: true, check: isJson },
  gz: { type: "application/gzip", inline: false, check: (b) => b[0] === 0x1f && b[1] === 0x8b },
  // A Python wheel is a zip archive. It is served as one: pip and uv go by its name.
  whl: { type: "application/zip", inline: false, check: isZip },
  // A Terraform provider's release archive.
  zip: { type: "application/zip", inline: false, check: isZip },
  avro: { type: "application/avro", inline: false, check: (b) => b[0] === 0x4f && b[1] === 0x62 && b[2] === 0x6a && b[3] === 0x01 },
};

function isJson(b) {
  try {
    JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(b));
    return true;
  } catch {
    return false;
  }
}

// env: STORAGE, the R2 bucket.
// tenants: tenants.json, or the tests' own.
// waitUntil: the request's, for sending its call records after the answer.
export async function handle(request, env, tenants = TENANTS, { waitUntil } = {}) {
  current.env = env;
  try {
    return await answer(request, env, tenants);
  } finally {
    // Without the binding (the tests' own environments) the records are let go.
    if (!env.CALL_LOG) callLog.sink.pending = [];
    const sent = Promise.all([callLog.sink.send(), ...current.notices.splice(0)]);
    if (waitUntil) waitUntil(sent);
    else await sent;
  }
}

// A tenant as the service reads it: private unless it says "private": false, so a
// tenant added without the flag never serves anything to the public by mistake.
export function settled(tenant) {
  return tenant && { ...tenant, private: tenant.private !== false };
}

async function answer(request, env, tenants) {
  const url = new URL(request.url);
  const tenantId = url.pathname.split("/")[1];
  const tenant = settled(tenants[tenantId]);
  const cors = corsHeaders(request, tenant);
  try {
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    if (request.method === "POST" && url.pathname === "/_clean") {
      await cleaner(request);
      const now = Date.now();
      const last = await env.STORAGE.get(LAST_CLEAN);
      if (last && now - Number(await last.text()) < CLEAN_EVERY_HOURS * 3600e3) throw status(429, "cleaned recently");
      await env.STORAGE.put(LAST_CLEAN, String(now));
      return json(await clean(env, tenants, now), 200);
    }
    if (!tenant) throw status(404, "not found");
    if (url.pathname === `/${tenantId}/list` && request.method === "GET") return await list(request, env, url, tenantId, tenant);
    if (tenant.private && tenant.inbox) {
      const answered = await buffer(request, env, url, tenantId, tenant);
      if (answered) return answered;
    }
    if (tenant.providers && (request.method === "GET" || request.method === "HEAD")) {
      const route = url.pathname.match(PROVIDER_INDEX);
      if (route && route[1] === tenantId) return await providerIndex(request, env, url, route);
    }
    if (tenant.simple && (request.method === "GET" || request.method === "HEAD")) {
      const route = url.pathname.match(SIMPLE);
      if (route && route[1] === tenantId) return await simpleIndex(request, env, url, route);
    }
    if (request.method === "GET" || request.method === "HEAD") return await serve(url, env, request, tenant);
    if (request.method === "DELETE") return await deleteFile(request, env, url, tenantId, tenant);
    if (request.method === "PUT") return await moveHead(request, env, url, tenant);
    if (request.method === "POST" && url.pathname === `/${tenantId}/upload`) return json(await upload(request, env, tenantId, tenant), 200, cors);
    if (request.method === "POST" && url.pathname === `/${tenantId}/files`) return json(await uploadFile(request, env, tenantId, tenant), 200, cors);
    throw unrouted();
  } catch (err) {
    return json({ error: err.message }, err.status || 500, cors);
  }
}

// A page of a private tenant's files (prefix f/, with "files") or of its buffer's
// folders (with "inbox"), for its readers, in name order. A public tenant is never
// listed, and says so with 405, as for a delete: unlike 404 (no such tenant, or a
// private one that keeps no files), it tells a deploy's check the tenant is there.
async function list(request, env, url, tenantId, tenant) {
  const prefix = url.searchParams.get("prefix") || "";
  if (!tenant.private) throw status(405, "a public tenant is never listed: its files are read by their addresses");
  const files = tenant.files && prefix.startsWith("f/");
  if (!files && !tenant.inbox) throw status(404, "this tenant isn't listed");
  await reader(request, tenant);
  if (files && !FILE_PREFIX.test(prefix)) throw status(400, "the prefix is f/, then part or all of an id, then /, then the start of a name");
  if (!files && !BUFFER_PREFIX.test(prefix)) throw status(400, "the prefix is inbox/, batches/ or rejected/ and folders under it");
  const asked = Number(url.searchParams.get("limit") || LIST_LIMIT);
  if (!Number.isInteger(asked) || asked < 1 || asked > LIST_LIMIT) throw status(400, `the limit is 1 to ${LIST_LIMIT}`);
  const page = await env.STORAGE.list({
    prefix: `${tenantId}/${prefix}`,
    limit: asked,
    cursor: url.searchParams.get("cursor") || undefined,
    ...(files && { include: ["customMetadata"] }),
  });
  const entries = page.objects.map((o) => (files ? fileEntry(tenantId, o) : { name: o.key.slice(tenantId.length + 1), size: o.size, uploaded: o.uploaded }));
  return json({ files: entries, cursor: page.truncated ? page.cursor : null }, 200, privateHeaders(request, tenant));
}

// A stored file as a listing gives it: where it is, and what its upload said of it.
function fileEntry(tenantId, o) {
  const [, , id, name] = o.key.split("/");
  const meta = o.customMetadata || {};
  const metadata = {};
  for (const key of ["label", "kept", "by", "for", "subject"]) if (meta[key] !== undefined) metadata[key] = meta[key];
  const uploaded = meta.uploaded || new Date(o.uploaded).toISOString();
  return { name, id, url: `/${o.key}`, size: o.size, uploaded, metadata };
}

// Terraform's provider network mirror protocol, from the archives a tenant
// with "providers" keeps: each uploaded with its provider's address
// (<hostname>/<namespace>/<type>) as its subject, and named as the provider's
// release names it. An archive's id is its SHA-256, which is the "zh:" hash a
// .terraform.lock.hcl pins, so Terraform checks what it gets here. Short
// lived at Cloudflare and in a client, as a new version can come in.
async function providerIndex(request, env, url, route) {
  const [, tenantId, hostname, namespace, type, asked] = route;
  const subject = `${hostname}/${namespace}/${type}`;
  const versions = {};
  let cursor;
  do {
    const page = await env.STORAGE.list({ prefix: `${tenantId}/f/`, cursor, include: ["customMetadata"] });
    for (const o of page.objects) {
      if (o.customMetadata?.subject !== subject) continue;
      const [, , id, name] = o.key.split("/");
      const archive = name.match(PROVIDER_ARCHIVE);
      if (!archive || archive[1] !== type) continue;
      const [, , version, os, arch] = archive;
      versions[version] ??= {};
      versions[version][`${os}_${arch}`] = { url: `${url.origin}/${o.key}`, hashes: [`zh:${id}`] };
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  const headers = { "Cache-Control": `public, max-age=${PROVIDER_INDEX_SECONDS}`, "Access-Control-Allow-Origin": "*" };
  if (asked === "index") return json({ versions: Object.fromEntries(Object.keys(versions).sort(byVersion).map((v) => [v, {}])) }, 200, headers);
  if (!versions[asked]) throw status(404, `${subject} ${asked} isn't mirrored here`);
  return json({ archives: versions[asked] }, 200, headers);
}

// A simple repository index (PEP 503) of one project, from the files a tenant
// with "simple" keeps: each uploaded with the project's normalized name as its
// subject. Each link carries the file's SHA-256, its id here, which is the hash
// a lock pins, so pip checks what it gets. Short lived, as files come in.
async function simpleIndex(request, env, url, route) {
  const [, tenantId, asked] = route;
  const project = normalize(asked);
  const links = [];
  let cursor;
  do {
    const page = await env.STORAGE.list({ prefix: `${tenantId}/f/`, cursor, include: ["customMetadata"] });
    for (const o of page.objects) {
      if (o.customMetadata?.subject !== project) continue;
      const [, , id, name] = o.key.split("/");
      links.push([name, `${url.origin}/${o.key}#sha256=${id}`]);
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  if (!links.length) throw status(404, `${project} isn't mirrored here`);
  links.sort(([a], [b]) => a.localeCompare(b));
  const body = `<!DOCTYPE html>\n<html><head><meta name="pypi:repository-version" content="1.0"><title>Links for ${project}</title></head><body>\n`
    + links.map(([name, href]) => `<a href="${href}">${name}</a><br>\n`).join("")
    + "</body></html>\n";
  return new Response(request.method === "HEAD" ? null : body, {
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": `public, max-age=${PROVIDER_INDEX_SECONDS}`, "Access-Control-Allow-Origin": "*" },
  });
}

// Versions in release order: 9.0.0 before 10.0.0, and a prerelease before its release.
export function byVersion(a, b) {
  const [ma, pa = ""] = a.split(/-(.*)/s);
  const [mb, pb = ""] = b.split(/-(.*)/s);
  const na = ma.split(".").map(Number);
  const nb = mb.split(".").map(Number);
  for (let i = 0; i < 3; i++) if (na[i] !== nb[i]) return na[i] - nb[i];
  if (pa === pb) return 0;
  if (!pa) return 1;
  if (!pb) return -1;
  return pa.localeCompare(pb);
}

// A request for a tenant's buffer; nothing if it's for something else.
async function buffer(request, env, url, tenantId, tenant) {
  const headers = privateHeaders(request, tenant);
  const route = url.pathname.match(BUFFER);
  if (!route || route[1] !== tenantId) return null;
  const key = url.pathname.slice(1);
  if (request.method === "PUT") {
    await writer(request, tenant);
    const bytes = new Uint8Array(await request.arrayBuffer());
    if (bytes.length > BUFFER_MAX_BYTES) throw status(413, `the file is over ${BUFFER_MAX_BYTES} bytes`);
    const kind = FILE_TYPES[extension(key)];
    if (!kind.check(bytes)) throw status(400, `${route[2]} is not ${extension(key)}`);
    await env.STORAGE.put(key, bytes);
    if (route[3] === "inbox") current.notices.push(notify(env, tenantId, route[2], bytes.length));
    return json({ name: route[2], size: bytes.length }, 200, headers);
  }
  if (request.method === "GET" || request.method === "HEAD") {
    await reader(request, tenant);
    const object = await env.STORAGE.get(key);
    if (!object) throw status(404, "not found");
    const type = FILE_TYPES[extension(key)].type;
    return new Response(request.method === "HEAD" ? null : object.body, { headers: { "Content-Type": type, ...headers } });
  }
  if (request.method === "DELETE") {
    const token = bearer(request);
    if (!isJwt(token)) throw status(401, "deleting takes an OpenID Connect token");
    const { by, principals } = await verify(token);
    if (!allowed(principals, tenant.delete)) throw status(403, `${by} may not delete here`);
    await env.STORAGE.delete(key);
    return new Response(null, { status: 204, headers });
  }
  throw status(405, "no such route: not allowed");
}

// A private tenant's file, for a principal on its "delete" list, such as a draft its
// approver has signed. A public tenant's file is cached for good, so it is never
// deleted on request, and a kept file never is.
async function deleteFile(request, env, url, tenantId, tenant) {
  const file = url.pathname.match(FILE);
  if (!file || file[1] !== tenantId || !tenant.files) throw unrouted();
  if (!tenant.private) throw status(405, "a public tenant's files are cached for good: none is deleted on request");
  const token = bearer(request);
  if (!isJwt(token)) throw status(401, "deleting takes an OpenID Connect token");
  const { by, principals } = await verify(token);
  if (!allowed(principals, tenant.delete)) throw status(403, `${by} may not delete here`);
  const key = url.pathname.slice(1);
  const object = await env.STORAGE.get(key);
  if (!object) throw status(404, "not found");
  if (object.customMetadata?.kept === "true") throw status(409, "a kept file is never deleted");
  await env.STORAGE.delete(key);
  return new Response(null, { status: 204, headers: privateHeaders(request, tenant) });
}

// A photo, from Cloudflare's cache where it can be (the Cache API works on
// the custom domain, not on pages.dev), else from the bucket. A private
// tenant's only to its readers, and never from or into a cache.
async function serve(url, env, request, tenant) {
  const closed = tenant.private && !publicFile(url, tenant);
  if (closed) await reader(request, tenant);
  const head = url.pathname.match(HEAD);
  if (head) return head[3] ? json(await headLog(env, head, tenant), 200, privateHeaders(request, tenant)) : await serveHead(request, env, head, tenant);
  const photo = url.pathname.match(PHOTO);
  const file = !photo && url.pathname.match(FILE);
  const kind = file && FILE_TYPES[extension(file[3])];
  if (!photo && !(kind && tenant.files)) throw unrouted();
  const cache = !closed && request.method === "GET" && globalThis.caches?.default;
  const hit = cache && (await cache.match(request));
  if (hit) return hit;
  const object = await env.STORAGE.get(url.pathname.slice(1));
  if (!object) throw status(404, "not found");
  const headers = {
    "Content-Type": photo ? FORMATS[photo[4]] : kind.type,
    ETag: object.httpEtag,
    ...(closed
      ? privateHeaders(request, tenant)
      : { "Cache-Control": "public, max-age=31536000, immutable", "Access-Control-Allow-Origin": "*" }),
  };
  if (file) Object.assign(headers, fileHeaders(file[3], kind));
  const response = new Response(request.method === "HEAD" ? null : object.body, { headers });
  if (cache) await cache.put(request, response.clone());
  return response;
}

// Whether this address is a file of a type the private tenant keeps public.
function publicFile(url, tenant) {
  const file = url.pathname.match(FILE);
  return Boolean(file && tenant.public_types?.includes(extension(file[3])));
}

// An uploaded file never runs as a page of this site: an SVG's scripts stay off.
function fileHeaders(name, kind) {
  return {
    "Content-Disposition": `${kind.inline ? "inline" : "attachment"}; filename="${name}"`,
    "Content-Security-Policy": "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; sandbox",
    "X-Content-Type-Options": "nosniff",
  };
}

function privateHeaders(request, tenant) {
  return { ...corsHeaders(request, tenant), "Cache-Control": "private, no-store", Vary: "Authorization, Origin" };
}

// The head's record, and its bucket etag for moving it, or null if it has
// never moved. Only a private tenant with "heads" has any.
async function readHead(env, tenantId, name, tenant) {
  if (!tenant.private || !tenant.heads) throw status(404, "this tenant has no heads");
  const object = await env.STORAGE.get(`${tenantId}/h/${name}`);
  return object && { record: JSON.parse(await object.text()), etag: object.etag };
}

async function serveHead(request, env, [, tenantId, name], tenant) {
  const head = await readHead(env, tenantId, name, tenant);
  if (!head) throw status(404, "not found");
  const { hash, key } = head.record;
  const object = await env.STORAGE.get(key);
  if (!object) throw status(404, `${hash} is no longer stored`);
  const fileName = key.split("/").pop();
  const kind = FILE_TYPES[extension(fileName)];
  const headers = { "Content-Type": kind.type, ETag: `"${hash}"`, ...privateHeaders(request, tenant), ...fileHeaders(fileName, kind) };
  return new Response(request.method === "HEAD" ? null : object.body, { headers });
}

// Where the head points now, then where it pointed before, newest first.
async function headLog(env, [, tenantId, name], tenant) {
  const head = await readHead(env, tenantId, name, tenant);
  if (!head) throw status(404, "not found");
  const { hash, time, principal } = head.record;
  const earlier = (await listAll(env, `${tenantId}/l/${name}/`)).map((o) => o.customMetadata);
  // The current place is in the log too if a move from it failed.
  const log = earlier.filter((e) => !(e.hash === hash && e.time === time));
  return { name, log: [{ hash, time, principal }, ...log] };
}

// Moves a head to a stored file's hash ({"hash": "<sha256>"}), if it still
// points where the request says: If-Match with its current hash, or
// If-None-Match: * for its first move.
async function moveHead(request, env, url, tenant) {
  const route = url.pathname.match(HEAD);
  if (!route || route[3]) throw unrouted();
  const [, tenantId, name] = route;
  const { login } = await writer(request, tenant);
  const head = await readHead(env, tenantId, name, tenant);
  const expected = (request.headers.get("If-Match") || "").replace(/^W\//, "").replace(/"/g, "").trim();
  const first = request.headers.get("If-None-Match")?.trim() === "*";
  if (head ? expected !== head.record.hash : !first) {
    throw status(412, head ? `${name} points at ${head.record.hash}` : `${name} has never moved: send If-None-Match: *`);
  }
  const hash = await request.json().then((b) => b?.hash, () => undefined);
  if (typeof hash !== "string" || !HASH.test(hash)) throw status(400, 'the body is {"hash": "<sha256 of a stored file>"}');
  const { objects } = await env.STORAGE.list({ prefix: `${tenantId}/f/${hash}/`, limit: 1 });
  if (!objects.length) throw status(404, `no stored file has the hash ${hash}`);
  // Already there: nothing moved, and nothing to add to the log.
  if (head?.record.hash === hash) return json(head.record, 200, { ETag: `"${hash}"` });

  if (head) await logHead(env, tenantId, name, head.record);
  const record = { hash, key: objects[0].key, time: new Date().toISOString(), principal: login };
  const onlyIf = head ? { etagMatches: head.etag } : { etagDoesNotMatch: "*" };
  const moved = await env.STORAGE.put(`${tenantId}/h/${name}`, JSON.stringify(record), { onlyIf });
  if (!moved) throw status(412, `${name} moved just now`);
  return json(record, 200, { ETag: `"${hash}"` });
}

// A log entry's key sorts newest first, and is the same if written twice.
function logHead(env, tenantId, name, { hash, time, principal }) {
  const order = String(9999999999999 - Date.parse(time)).padStart(13, "0");
  return env.STORAGE.put(`${tenantId}/l/${name}/${order}-${hash}`, "", { customMetadata: { hash, time, principal } });
}

// Stores the sizes of one photo, and answers its description.
export async function upload(request, env, tenantId, tenant) {
  const { login } = await writer(request, tenant);
  const form = await request.formData();
  const files = {};
  for (const [name, file] of form.entries()) {
    const m = name.match(/^(\d+)\.(jpg|webp)$/);
    if (!m || typeof file === "string") throw status(400, `unexpected field ${name}`);
    const width = Number(m[1]);
    if (width < 1 || width > WIDTHS.at(-1)) throw status(400, `${name}: wider than ${WIDTHS.at(-1)}`);
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (bytes.length > MAX_BYTES) throw status(413, `${name} is over ${MAX_BYTES} bytes`);
    if (!looksLike(m[2], bytes)) throw status(400, `${name} is not a ${m[2]}`);
    files[name] = { width, format: m[2], bytes };
  }
  const jpgs = Object.values(files).filter((f) => f.format === "jpg").sort((a, b) => a.width - b.width);
  if (!jpgs.length) throw status(400, "no JPEG");
  const widths = jpgs.map((f) => f.width);
  const formats = Object.values(files).some((f) => f.format === "webp") ? ["webp", "jpg"] : ["jpg"];
  for (const w of widths) if (formats.includes("webp") && !files[`${w}.webp`]) throw status(400, `no ${w}.webp`);

  // Named by the largest JPEG's content: the same photo twice is one photo.
  const largest = jpgs.at(-1);
  const id = await hash(largest.bytes);
  const { width, height } = jpegSize(largest.bytes);
  const uploaded = new Date().toISOString();
  await Promise.all(
    Object.entries(files).map(([name, f]) =>
      env.STORAGE.put(`${tenantId}/p/${id}/${name}`, f.bytes, {
        httpMetadata: { contentType: FORMATS[f.format] },
        customMetadata: { uploaded, by: login },
      }),
    ),
  );
  return { id, width, height, widths, formats };
}

// Stores one file, named by its content, and answers its description.
export async function uploadFile(request, env, tenantId, tenant) {
  if (!tenant.files) throw status(404, "this site keeps no files here");
  const who = await writer(request, tenant);
  const form = await request.formData();
  const file = form.get("file");
  for (const field of form.keys()) {
    if (!["file", "name", "label", "kept", "for", "subject"].includes(field)) throw status(400, `unexpected field ${field}`);
  }
  if (!file || typeof file === "string") throw status(400, "no file");
  const name = String(form.get("name") || file.name || "").trim();
  if (!WHOLE_FILE_NAME.test(name)) throw status(400, `the name is letters, digits, dots, dashes and underscores, at most ${NAME_MAX}`);
  const ext = extension(name);
  const kind = FILE_TYPES[ext];
  if (!kind || !tenant.files.types.includes(ext)) throw status(415, `${tenantId} takes ${tenant.files.types.join(", ")}, not .${ext}`);
  const max = Math.min(tenant.files.max_bytes || FILE_MAX_BYTES, 100 * 1024 * 1024);
  if (file.size > max) throw status(413, `${name} is over ${max} bytes`);
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (bytes.length > max) throw status(413, `${name} is over ${max} bytes`);
  if (!kind.check(bytes)) throw status(400, `${name} is not a .${ext} file`);
  if (tenant.providers) providerUpload(name, String(form.get("subject") || "").trim());
  if (tenant.simple) packageUpload(name, String(form.get("subject") || "").trim());
  const label = String(form.get("label") || "").trim().slice(0, LABEL_CHARS);
  // What the file is about, such as a card, so a listing can find a subject's files.
  const subject = String(form.get("subject") || "").trim().slice(0, LABEL_CHARS);
  // A tenant whose files are all kept (sources: papers and signed objects) keeps every upload.
  // "kept": true keeps every upload; false keeps none, whatever the upload asks (drafts).
  if (tenant.files.kept === false && form.get("kept") === "true") throw status(400, "this tenant keeps no file: kept is not taken");
  const kept = tenant.files.kept === true || form.get("kept") === "true";

  const id = await hash(bytes, 32);
  const key = `${tenantId}/f/${id}/${name}`;
  const before = await env.STORAGE.get(key);
  // Once kept, always kept: uploading a kept document again as a normal file doesn't unkeep it.
  const keep = kept || before?.customMetadata?.kept === "true";
  const customMetadata = { uploaded: new Date().toISOString(), by: who.login, kept: String(keep) };
  if (label) customMetadata.label = label;
  if (subject) customMetadata.subject = subject;
  if (who.app && form.get("for")) customMetadata.for = String(form.get("for")).slice(0, LABEL_CHARS);
  await env.STORAGE.put(key, bytes, { httpMetadata: { contentType: kind.type }, customMetadata });
  return { id, name, url: `/${key}`, type: kind.type, size: bytes.length, label, subject, kept: keep };
}

// A provider archive is kept under its provider's address, as its release names it.
function providerUpload(name, subject) {
  const archive = name.match(PROVIDER_ARCHIVE);
  if (!archive) throw status(400, "a provider archive is named terraform-provider-<type>_<version>_<os>_<arch>.zip");
  const address = subject.match(PROVIDER_SUBJECT);
  if (!address) throw status(400, "the subject is the provider's address, <hostname>/<namespace>/<type>");
  if (address[3] !== archive[1]) throw status(400, `${name} is not an archive of ${subject}`);
}

// A package's file is kept under its project's normalized name, which starts its name.
function packageUpload(name, subject) {
  if (!PROJECT.test(subject)) throw status(400, "the subject is the project's normalized name (PEP 503)");
  // The name, then its version, which starts with a digit: pytest_bdd-8.1.0 is pytest-bdd's, not pytest's.
  const rest = normalize(name).startsWith(`${subject}-`) && normalize(name).slice(subject.length + 1);
  if (!rest || !/^\d/.test(rest)) throw status(400, `${name} is not a file of ${subject}`);
}

// Who may write to the tenant: an OpenID Connect token's principal in its
// "write" list, else, on a public tenant with a "repository", a GitHub token
// that may push to it. A private tenant takes no GitHub token.
async function writer(request, tenant) {
  const token = bearer(request);
  if (isJwt(token)) {
    const { by, principals } = await verify(token);
    if (!allowed(principals, tenant.write)) throw status(403, `${by} may not write here`);
    // A service on the server uploads for a person, as an app does: it may say whom ("for").
    return { login: by, app: by.startsWith("k8s:") };
  }
  if (tenant.private || !tenant.repository) throw status(401, "this tenant takes OpenID Connect tokens only");
  return editor(request, tenant.repository);
}

// A private tenant's reader: an OpenID Connect token's principal in its
// "read" or "write" list. No GitHub token reads a private tenant.
async function reader(request, tenant) {
  const token = bearer(request);
  if (!isJwt(token)) throw status(401, "this tenant takes OpenID Connect tokens only");
  const { by, principals } = await verify(token);
  if (!allowed(principals, [...(tenant.read || []), ...(tenant.write || [])])) throw status(403, `${by} may not read here`);
}

// Who may start the clean-up: an OpenID Connect token's principal in issuers.json's "clean".
async function cleaner(request) {
  const token = bearer(request);
  if (!isJwt(token)) throw status(401, "the clean-up takes an OpenID Connect token");
  const { by, principals } = await verify(token);
  if (!allowed(principals, CLEANERS)) throw status(403, `${by} may not start the clean-up`);
}

function bearer(request) {
  const token = (request.headers.get("Authorization") || "").replace(/^Bearer\s*/i, "").trim();
  if (!token) throw status(401, "sign in first");
  return token;
}

// Who is behind the request's token, if it may push to the repository;
// anything else is refused. A person's token is checked on the repository
// itself; a GitHub App's installation token (ghs_…), which can't ask who its
// user is, must list the repository among its installation's, with push
// (contents: write).
async function editor(request, repository) {
  const token = bearer(request);
  const key = await hash(new TextEncoder().encode(`${token}\n${repository}`), 32);
  const now = allowedCache.now();
  const hit = allowedCache.entries.get(key);
  if (hit && hit.until > now) return { login: hit.login, app: hit.app };
  allowedCache.entries.delete(key);
  const headers = { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "User-Agent": "sustenaut-storage" };
  const who = token.startsWith("ghs_")
    ? { login: "github-app", app: true, ...(await installation(headers, repository)) }
    : { login: await person(headers, repository), app: false };
  // The oldest entry goes first when the cache is full.
  if (allowedCache.entries.size >= ALLOWED_MAX) allowedCache.entries.delete(allowedCache.entries.keys().next().value);
  allowedCache.entries.set(key, { login: who.login, app: who.app, until: now + ALLOWED_FOR_MS });
  return who;
}

// GitHub's answer, or a 503 if it gives none in time or fails.
async function gitHub(url, headers) {
  try {
    return await callLog.caller.call("github.repo-ops", "check-push", { method: "GET", url, headers });
  } catch (err) {
    if (!(err instanceof Unavailable)) throw err;
    if (err.answer) throw status(503, `GitHub said ${err.answer.status}; try again`);
    if (/timed out/.test(err.detail)) throw status(503, `GitHub didn't answer within ${TIMEOUT_MS / 1000} s; try again`);
    throw status(503, `GitHub can't be reached: ${err.detail.replace(/^no answer: /, "")}`);
  }
}

async function installation(headers, repository) {
  for (let page = 1; page <= 10; page++) {
    const r = await gitHub(`https://api.github.com/installation/repositories?per_page=100&page=${page}`, headers);
    if (!r.ok) throw status(403, `GitHub said ${r.status} for the app's repositories`);
    const { repositories = [] } = await r.json();
    const repo = repositories.find((x) => x.full_name?.toLowerCase() === repository.toLowerCase());
    if (repo) {
      if (!repo.permissions?.push) throw status(403, `the app can't write to ${repository}`);
      return {};
    }
    if (repositories.length < 100) break;
  }
  throw status(403, `the app isn't installed on ${repository}`);
}

async function person(headers, repository) {
  const repo = await gitHub(`https://api.github.com/repos/${repository}`, headers);
  if (!repo.ok) throw status(403, `GitHub said ${repo.status} for ${repository}`);
  if (!(await repo.json()).permissions?.push) throw status(403, `that token can't write to ${repository}`);
  const user = await gitHub("https://api.github.com/user", headers);
  return user.ok ? (await user.json()).login || "?" : "?";
}

function extension(name) {
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
}

// Deletes each tenant's photos its site doesn't use and that are older
// than GRACE_DAYS. A tenant whose list can't be read, or comes back empty
// while it has photos, is left alone rather than emptied on a bad day, and
// a private tenant always is.
// A tenant with "expire_days" (drafts): its files older than that go, private or not,
// kept ones never; nothing asks a list which are in use. A file one of its heads points at
// stays, however old, or the head could be neither read nor moved again. Where a head
// pointed before that goes from its log. The heads are read last, just before deleting.
async function expire(env, tenantId, tenant, now) {
  const cutoff = now - tenant.expire_days * 86400e3;
  const old = (await listAll(env, `${tenantId}/f/`))
    .filter((o) => o.customMetadata?.kept !== "true")
    .filter((o) => Date.parse(o.customMetadata?.uploaded || o.uploaded) < cutoff)
    .map((o) => o.key);
  const moves = tenant.heads ? await listAll(env, `${tenantId}/l/`) : [];
  const past = moves.filter((o) => Date.parse(o.customMetadata?.time) < cutoff).map((o) => o.key);
  const named = new Set();
  for (const { key } of tenant.heads ? await listAll(env, `${tenantId}/h/`) : []) {
    named.add(JSON.parse(await (await env.STORAGE.get(key)).text()).key);
  }
  const doomed = [...old.filter((key) => !named.has(key)), ...past];
  for (let i = 0; i < doomed.length; i += 1000) await env.STORAGE.delete(doomed.slice(i, i + 1000));
  return { deleted: doomed };
}

export async function clean(env, tenants = TENANTS, now = Date.now()) {
  const report = {};
  for (const [tenantId, given] of Object.entries(tenants)) {
    const tenant = settled(given);
    if (tenant.expire_days) {
      report[tenantId] = await expire(env, tenantId, tenant, now);
      continue;
    }
    if (tenant.private) {
      report[tenantId] = { skipped: "private: nothing is cleaned" };
      continue;
    }
    if (!tenant.in_use) {
      report[tenantId] = { skipped: "no in_use list: nothing is cleaned" };
      continue;
    }
    const response = await fetch(tenant.in_use, { signal: AbortSignal.timeout(TIMEOUT_MS) }).catch((err) => ({ ok: false, status: err.message }));
    if (!response.ok) {
      report[tenantId] = { skipped: `${tenant.in_use}: ${response.status}` };
      continue;
    }
    const lists = await response.json();
    const cutoff = now - GRACE_DAYS * 86400e3;
    const doomed = [];
    const skipped = [];
    // Photos, then files; files only when the list says which are used, and never kept ones.
    const kinds = [["p", "photos", lists.photos || []]];
    if (Array.isArray(lists.files)) kinds.push(["f", "files", lists.files]);
    for (const [prefix, what, list] of kinds) {
      const used = new Set(list);
      const objects = (await listAll(env, `${tenantId}/${prefix}/`)).filter((o) => o.customMetadata?.kept !== "true");
      if (!used.size && objects.length) {
        skipped.push(`${tenant.in_use} lists no ${what}`);
        continue;
      }
      doomed.push(
        ...objects
          .filter((o) => !used.has(o.key.split("/")[2]))
          .filter((o) => Date.parse(o.customMetadata?.uploaded || o.uploaded) < cutoff)
          .map((o) => o.key),
      );
    }
    for (let i = 0; i < doomed.length; i += 1000) await env.STORAGE.delete(doomed.slice(i, i + 1000));
    report[tenantId] = skipped.length ? { deleted: doomed, skipped: skipped.join("; ") } : { deleted: doomed };
  }
  return report;
}

async function listAll(env, prefix) {
  const objects = [];
  let cursor;
  do {
    const page = await env.STORAGE.list({ prefix, cursor, include: ["customMetadata"] });
    objects.push(...page.objects);
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return objects;
}

function corsHeaders(request, tenant) {
  const origin = request.headers.get("Origin");
  const ok = origin && tenant && ((tenant.origins || []).includes(origin) || /^http:\/\/localhost(:\d+)?$/.test(origin));
  return ok
    ? { "Access-Control-Allow-Origin": origin, "Access-Control-Allow-Methods": "POST, GET", "Access-Control-Allow-Headers": "Authorization", Vary: "Origin" }
    : { Vary: "Origin" };
}

function looksLike(format, b) {
  if (format === "jpg") return b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
  return String.fromCharCode(...b.slice(0, 4)) === "RIFF" && String.fromCharCode(...b.slice(8, 12)) === "WEBP";
}

// A JPEG's size, from its first start-of-frame marker.
export function jpegSize(b) {
  let i = 2;
  while (i + 9 < b.length) {
    if (b[i] !== 0xff) throw status(400, "not a JPEG");
    const marker = b[i + 1];
    const length = (b[i + 2] << 8) | b[i + 3];
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      return { height: (b[i + 5] << 8) | b[i + 6], width: (b[i + 7] << 8) | b[i + 8] };
    }
    i += 2 + length;
  }
  throw status(400, "a JPEG without a size");
}

async function hash(bytes, length = 8) {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return [...digest.slice(0, length)].map((x) => x.toString(16).padStart(2, "0")).join("");
}

// A request no route here answers, as opposed to one for something not stored:
// tests/openapi.test.js holds every route in openapi.json to not getting this.
function unrouted() {
  return status(404, "no such route");
}

function status(code, message) {
  const err = new Error(message);
  err.status = code;
  return err;
}

function json(body, code, headers = {}) {
  return new Response(JSON.stringify(body), { status: code, headers: { "Content-Type": "application/json", ...headers } });
}
