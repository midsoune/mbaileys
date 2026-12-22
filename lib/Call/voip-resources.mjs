/**
 * Based on baileys by .
 * Copyright (c) 2026  — baileys
 * See ../../-LICENSE.txt.
 */
import { existsSync, mkdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { WebSocket } from "ws";

export const VOIP_RESOURCE_FILES = Object.freeze({
    wasm: "assets/wasm/whatsapp.wasm",
    worker: "assets/wasm/worker-modules.js",
    loader: "assets/wasm/loader.js",
});

export class VoipResourceError extends Error {
    constructor(message, options = {}) {
        super(message, options);
        this.name = "VoipResourceError";
        this.code = options.code ?? "VOIP_RESOURCES_UNAVAILABLE";
        this.capabilities = options.capabilities;
    }
}

const pathFor = (resourcesPath, relative) => join(resolve(resourcesPath), relative);
const present = file => {
    if (!existsSync(file)) return false;
    const stats = statSync(file);
    return stats.isFile() && stats.size > 0;
};
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);
// Downloaded worker/loader code runs with full Node privileges (vm context in
// wasm-engine, runInThisContext in the worker bootstrap), so a resource URL is
// code execution. Only fetch it over HTTPS from a WhatsApp host, from a host
// the caller explicitly allowlisted, or when a SHA-256 pin verifies the bytes.
const DEFAULT_RESOURCE_HOST_SUFFIXES = Object.freeze(["whatsapp.net", "whatsapp.com"]);
const MAX_RESOURCE_BYTES = Object.freeze({ wasm: 64 * 1024 * 1024, worker: 32 * 1024 * 1024, loader: 32 * 1024 * 1024 });
const MAX_REDIRECTS = 5;
const FETCH_TIMEOUT_MS = 30_000;

const normalizeAllowedHosts = value => {
    if (!value) return [];
    const list = Array.isArray(value) ? value : String(value).split(",");
    return list.map(entry => String(entry).trim().toLowerCase()).filter(Boolean);
};
const hostMatches = (hostname, entry) => entry.startsWith("*.")
    ? hostname === entry.slice(2) || hostname.endsWith(entry.slice(1))
    : hostname === entry || hostname.endsWith(`.${entry}`);
const isAllowedResourceHost = (hostname, allowedHosts) => {
    const host = hostname.toLowerCase();
    return DEFAULT_RESOURCE_HOST_SUFFIXES.some(suffix => hostMatches(host, suffix)) ||
        allowedHosts.some(entry => hostMatches(host, entry));
};
// Accepts hex, base64, or SRI form ("sha256-<base64>"); returns a Buffer.
const parseSha256Pin = (value, label) => {
    if (value == null || value === "") return null;
    let text = String(value).trim();
    if (text.toLowerCase().startsWith("sha256-")) text = text.slice("sha256-".length);
    const bytes = /^[0-9a-fA-F]{64}$/.test(text) ? Buffer.from(text, "hex") : Buffer.from(text, "base64");
    if (bytes.length !== 32) {
        throw new VoipResourceError(`${label} SHA-256 pin is not a valid SHA-256 digest.`, {
            code: "VOIP_RESOURCE_HASH_INVALID",
        });
    }
    return bytes;
};
const verifySha256Pin = (bytes, pin, label) => {
    if (!pin) return;
    const digest = createHash("sha256").update(bytes).digest();
    if (!timingSafeEqual(digest, pin)) {
        throw new VoipResourceError(`${label} failed SHA-256 verification; refusing to use it.`, {
            code: "VOIP_RESOURCE_HASH_MISMATCH",
        });
    }
};
const resourceOptions = (options = {}) => ({
    allowedHosts: normalizeAllowedHosts(options.allowedHosts ?? options.allowedResourceHosts),
    hashes: {
        wasm: parseSha256Pin(options.resourceHashes?.wasm ?? options.hashes?.wasm, "VOIP wasm"),
        worker: parseSha256Pin(options.resourceHashes?.worker ?? options.hashes?.worker, "VOIP worker"),
        loader: parseSha256Pin(options.resourceHashes?.loader ?? options.hashes?.loader, "VOIP loader"),
    },
});

const assertUrl = (value, label, protocols, loopbackOnly = false) => {
    let url;
    try {
        url = new URL(value);
    }
    catch (cause) {
        throw new VoipResourceError(`${label} is not a valid URL.`, {
            code: "VOIP_RESOURCE_URL_INVALID",
            cause,
        });
    }
    if (!protocols.includes(url.protocol) || url.username || url.password) {
        throw new VoipResourceError(`${label} must use ${protocols.join(" or ")} without embedded credentials.`, {
            code: "VOIP_RESOURCE_URL_INVALID",
        });
    }
    if (loopbackOnly && !LOOPBACK_HOSTS.has(url.hostname.toLowerCase())) {
        throw new VoipResourceError(`${label} must point to a loopback address.`, {
            code: "VOIP_DEBUGGER_NOT_LOCAL",
        });
    }
    return url;
};

export const inspectVoipResources = (resourcesPath = "call-resources") => {
    const root = resolve(resourcesPath);
    const files = {
        wasm: pathFor(root, VOIP_RESOURCE_FILES.wasm),
        worker: pathFor(root, VOIP_RESOURCE_FILES.worker),
        loader: pathFor(root, VOIP_RESOURCE_FILES.loader),
    };
    const wasm = present(files.wasm);
    const worker = present(files.worker);
    const loader = present(files.loader);
    return {
        resourcesPath: root,
        wasm,
        worker,
        loader,
        complete: wasm && worker,
        files,
    };
};

/**
 * Detect whether a connected Baileys socket exposes a future/session-side
 * resource manifest. Authentication state is not a substitute for runtime assets.
 */
export const inspectSessionVoipResources = sock => {
    if (!sock) return { supported: false, reason: "No Baileys socket was supplied." };
    if (typeof sock.fetchVoipResources === "function") {
        return { supported: true, method: "fetchVoipResources" };
    }
    if (sock.voipResources && typeof sock.voipResources === "object") {
        return { supported: true, method: "voipResources" };
    }
    return {
        supported: false,
        reason: "The current Baileys socket does not expose a VOIP resource manifest.",
    };
};

const toBytes = value => {
    if (value == null) return undefined;
    if (Buffer.isBuffer(value)) return value;
    if (value instanceof Uint8Array) return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
    if (value instanceof ArrayBuffer) return Buffer.from(value);
    if (ArrayBuffer.isView(value)) return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
    return value;
};

const normalizeManifest = value => {
    if (!value || typeof value !== "object") return null;
    const wasmUrl = value.wasmUrl ?? value.wasm?.url;
    const workerUrl = value.workerUrl ?? value.worker?.url;
    const loaderUrl = value.loaderUrl ?? value.loader?.url;
    const wasmBinary = toBytes(value.wasmBinary ?? value.wasm?.bytes);
    const workerModulesCode = value.workerModulesCode ?? value.worker?.code;
    const loaderCode = value.loaderCode ?? value.loader?.code;
    if (!wasmUrl && !workerUrl && !wasmBinary && !workerModulesCode) return null;
    return {
        wasmUrl, workerUrl, loaderUrl, wasmBinary, workerModulesCode, loaderCode,
        hashes: {
            wasm: value.wasmSha256 ?? value.wasm?.sha256 ?? value.wasm?.integrity,
            worker: value.workerSha256 ?? value.worker?.sha256 ?? value.worker?.integrity,
            loader: value.loaderSha256 ?? value.loader?.sha256 ?? value.loader?.integrity,
        },
    };
};

const atomicWrite = (file, data) => {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const temporary = `${file}.tmp-${process.pid}-${randomBytes(5).toString("hex")}`;
    // These files are later executed; keep them owner-only.
    writeFileSync(temporary, data, { mode: 0o600 });
    try {
        renameSync(temporary, file);
    }
    catch (error) {
        rmSync(temporary, { force: true });
        throw error;
    }
};

const assertResourceUrl = (value, label, { allowedHosts, pin }) => {
    const url = assertUrl(value, label, ["https:"]);
    // A verified hash pin makes the host irrelevant; without one, only
    // WhatsApp hosts (or caller-allowlisted hosts) may serve executable code.
    if (!pin && !isAllowedResourceHost(url.hostname, allowedHosts)) {
        throw new VoipResourceError(
            `${label} host ${url.hostname} is not trusted. Use a WhatsApp host, pass allowedResourceHosts, or pin its SHA-256 via resourceHashes.`,
            { code: "VOIP_RESOURCE_HOST_UNTRUSTED" },
        );
    }
    return url;
};

const readCapped = async (response, maxBytes, label) => {
    const declared = Number(response.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > maxBytes) {
        throw new VoipResourceError(`${label} exceeds the ${maxBytes}-byte limit.`, {
            code: "VOIP_RESOURCE_TOO_LARGE",
        });
    }
    if (!response.body) return Buffer.from(await response.arrayBuffer());
    const chunks = [];
    let total = 0;
    for await (const chunk of response.body) {
        total += chunk.byteLength;
        if (total > maxBytes) {
            throw new VoipResourceError(`${label} exceeds the ${maxBytes}-byte limit.`, {
                code: "VOIP_RESOURCE_TOO_LARGE",
            });
        }
        chunks.push(Buffer.from(chunk));
    }
    return Buffer.concat(chunks, total);
};

// Fetches one resource, following redirects manually so every hop is
// re-validated (no HTTPS -> HTTP downgrade, no redirect to an untrusted host).
// Error messages carry the host only: resource URLs may hold signed queries.
const fetchResource = async (value, kind, options) => {
    const label = `VOIP ${kind} resource`;
    const pin = options.hashes[kind];
    let url = assertResourceUrl(value, `${label} URL`, { allowedHosts: options.allowedHosts, pin });
    for (let hop = 0; ; hop++) {
        const response = await fetch(url, {
            redirect: "manual",
            signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        });
        if (response.status >= 300 && response.status < 400) {
            const location = response.headers.get("location");
            await response.body?.cancel().catch(() => {});
            if (!location || hop >= MAX_REDIRECTS) {
                throw new VoipResourceError(`${label} redirect from ${url.hostname} was not followed.`, {
                    code: "VOIP_RESOURCE_REDIRECT_REFUSED",
                });
            }
            url = assertResourceUrl(new URL(location, url).href, `${label} redirect URL`, {
                allowedHosts: options.allowedHosts,
                pin,
            });
            continue;
        }
        if (!response.ok) {
            throw new VoipResourceError(`HTTP ${response.status} fetching ${label} from ${url.hostname}`, {
                code: "VOIP_RESOURCE_HTTP_ERROR",
            });
        }
        const bytes = await readCapped(response, MAX_RESOURCE_BYTES[kind], label);
        verifySha256Pin(bytes, pin, label);
        return bytes;
    }
};

// Loopback-only fetch for the local Chrome debugger endpoint. Redirects are
// refused outright so it cannot bounce to a non-loopback address.
const fetchDebuggerJson = async url => {
    const response = await fetch(url, {
        redirect: "manual",
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!response.ok) {
        throw new VoipResourceError(`HTTP ${response.status} fetching Chrome debugger target list`, {
            code: "VOIP_RESOURCE_HTTP_ERROR",
        });
    }
    return JSON.parse((await readCapped(response, 1024 * 1024, "Chrome debugger target list")).toString("utf8"));
};

const assertResourceBytes = (bytes, kind) => {
    if (!bytes?.length) {
        throw new VoipResourceError(`VOIP ${kind} resource is empty.`, {
            code: "VOIP_RESOURCE_MANIFEST_INCOMPLETE",
        });
    }
    if (bytes.length > MAX_RESOURCE_BYTES[kind]) {
        throw new VoipResourceError(`VOIP ${kind} resource exceeds the ${MAX_RESOURCE_BYTES[kind]}-byte limit.`, {
            code: "VOIP_RESOURCE_TOO_LARGE",
        });
    }
    if (kind === "wasm" && !(bytes[0] === 0x00 && bytes[1] === 0x61 && bytes[2] === 0x73 && bytes[3] === 0x6d)) {
        throw new VoipResourceError("VOIP wasm resource does not start with the WebAssembly magic bytes.", {
            code: "VOIP_RESOURCE_INVALID",
        });
    }
};

const downloadManifest = async (manifest, options = {}) => {
    const normalized = normalizeManifest(manifest);
    if (!normalized) return null;
    const resolved = resourceOptions(options);
    // Caller-supplied pins win; manifest pins apply when the caller set none.
    for (const kind of ["wasm", "worker", "loader"]) {
        resolved.hashes[kind] ??= parseSha256Pin(normalized.hashes[kind], `VOIP ${kind}`);
    }
    const result = { ...normalized };
    delete result.hashes;
    if (!result.wasmBinary && result.wasmUrl) {
        result.wasmBinary = await fetchResource(result.wasmUrl, "wasm", resolved);
    }
    if (!result.workerModulesCode && result.workerUrl) {
        result.workerModulesCode = (await fetchResource(result.workerUrl, "worker", resolved)).toString("utf8");
    }
    if (!result.loaderCode && result.loaderUrl) {
        result.loaderCode = (await fetchResource(result.loaderUrl, "loader", resolved)).toString("utf8");
    }
    if (!result.wasmBinary || !result.workerModulesCode) {
        throw new VoipResourceError("VOIP resource manifest must provide wasm bytes/URL and worker code/URL.", {
            code: "VOIP_RESOURCE_MANIFEST_INCOMPLETE",
        });
    }
    // Inline bytes/code from a provider/package/session manifest are checked
    // the same way when a pin is known.
    const wasmBytes = Buffer.from(result.wasmBinary);
    assertResourceBytes(wasmBytes, "wasm");
    verifySha256Pin(wasmBytes, resolved.hashes.wasm, "VOIP wasm resource");
    result.wasmBinary = wasmBytes;
    for (const [kind, code] of [["worker", result.workerModulesCode], ["loader", result.loaderCode]]) {
        if (code == null) continue;
        if (typeof code !== "string") {
            throw new VoipResourceError(`VOIP ${kind} resource code must be a string.`, {
                code: "VOIP_RESOURCE_INVALID",
            });
        }
        const bytes = Buffer.from(code);
        assertResourceBytes(bytes, kind);
        verifySha256Pin(bytes, resolved.hashes[kind], `VOIP ${kind} resource`);
    }
    return result;
};

const cdpRequest = (ws, method, params, pending, nextId) => new Promise((resolveResult, reject) => {
    const id = nextId.value++;
    const timeout = setTimeout(() => {
        pending.delete(id);
        reject(new VoipResourceError(`Timed out waiting for Chrome DevTools method ${method}`, {
            code: "VOIP_RESOURCE_CDP_TIMEOUT",
        }));
    }, 15000);
    pending.set(id, {
        resolve: value => { clearTimeout(timeout); resolveResult(value); },
        reject: error => { clearTimeout(timeout); reject(error); },
    });
    try {
        ws.send(JSON.stringify({ id, method, params }));
    }
    catch (error) {
        clearTimeout(timeout);
        pending.delete(id);
        reject(error);
    }
});

/** Fetch compatible resources from an already-open WhatsApp Web browser tab. */
export const fetchVoipResourcesFromBrowser = async ({
    debuggerUrl = process.env.CALL_CHROME_DEBUGGER_JSON_URL || "http://127.0.0.1:9222/json/list",
    wasmId = process.env.CALL_BROWSER_WASM_ID || "32180",
    allowedResourceHosts,
    resourceHashes,
} = {}) => {
    const debuggerEndpoint = assertUrl(debuggerUrl, "Chrome debugger URL", ["http:", "https:"], true);
    const targets = await fetchDebuggerJson(debuggerEndpoint.href);
    if (!Array.isArray(targets)) {
        throw new VoipResourceError("Chrome debugger endpoint did not return a target list.", {
            code: "VOIP_BROWSER_TARGETS_INVALID",
        });
    }
    const page = targets.find(target => {
        if (target?.type !== "page" || !target.webSocketDebuggerUrl) return false;
        try {
            return new URL(target.url).hostname.toLowerCase() === "web.whatsapp.com";
        }
        catch {
            return false;
        }
    });
    if (!page?.webSocketDebuggerUrl) {
        throw new VoipResourceError("No WhatsApp Web page found through the configured local browser debugger.", {
            code: "VOIP_BROWSER_PAGE_NOT_FOUND",
        });
    }
    const debuggerSocketUrl = assertUrl(page.webSocketDebuggerUrl, "Chrome DevTools WebSocket URL", ["ws:", "wss:"], true);
    const ws = new WebSocket(debuggerSocketUrl.href);
    const pending = new Map();
    const nextId = { value: 1 };
    const rejectPending = error => {
        for (const request of pending.values()) request.reject(error);
        pending.clear();
    };
    ws.on("error", error => rejectPending(new VoipResourceError(`Chrome DevTools connection failed: ${error.message}`, {
        code: "VOIP_BROWSER_CONNECTION_FAILED",
        cause: error,
    })));
    ws.on("close", () => rejectPending(new VoipResourceError("Chrome DevTools connection closed while fetching VOIP resources.", {
        code: "VOIP_BROWSER_CONNECTION_CLOSED",
    })));
    ws.on("message", raw => {
        let message;
        try {
            message = JSON.parse(raw.toString());
        }
        catch {
            return;
        }
        if (!message.id || !pending.has(message.id)) return;
        const request = pending.get(message.id);
        pending.delete(message.id);
        if (message.error) request.reject(new Error(message.error.message));
        else request.resolve(message.result);
    });
    try {
        await new Promise((resolveOpen, rejectOpen) => {
            ws.once("open", resolveOpen);
            ws.once("error", rejectOpen);
        });
        const expression = `(() => {
            try {
                const resource = require("WAWebVoipWebWasmWorkerResource");
                const id = ${JSON.stringify(wasmId)};
                return {
                    workerUrl: resource?.url || null,
                    wasmUrl: resource?.hsdp?.bxData?.[id]?.uri || null,
                    availableIds: Object.keys(resource?.hsdp?.bxData || {}),
                };
            } catch (error) { return { error: error.message }; }
        })()`;
        const evaluation = await cdpRequest(ws, "Runtime.evaluate", {
            expression,
            returnByValue: true,
            awaitPromise: true,
        }, pending, nextId);
        if (evaluation.exceptionDetails) {
            throw new VoipResourceError(evaluation.exceptionDetails.text || "Could not inspect WhatsApp Web resources.", {
                code: "VOIP_BROWSER_EVALUATION_FAILED",
            });
        }
        const info = evaluation.result?.value;
        if (info?.error) {
            throw new VoipResourceError(`Browser evaluation failed: ${info.error}`, {
                code: "VOIP_BROWSER_EVALUATION_FAILED",
            });
        }
        if (!info?.workerUrl || !info?.wasmUrl) {
            throw new VoipResourceError(`No resources found for WASM id ${wasmId}; available IDs: ${(info?.availableIds || []).join(", ")}`, {
                code: "VOIP_BROWSER_RESOURCES_NOT_FOUND",
            });
        }
        // URLs read out of the page are not trusted by themselves: they go
        // through the same HTTPS + host-allowlist/hash gate as any other URL.
        return downloadManifest(info, { allowedResourceHosts, resourceHashes });
    }
    finally {
        ws.removeAllListeners();
        if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) ws.close();
    }
};

/**
 * Fetch resources from caller-supplied URLs. URLs are never used by default,
 * and each must be HTTPS on a WhatsApp/allowlisted host or match a SHA-256
 * pin in resourceHashes ({ wasm, worker, loader }).
 */
export const fetchVoipResourcesFromUrls = async ({
    wasmUrl, workerUrl, loaderUrl, allowedResourceHosts, resourceHashes,
} = {}) => {
    if (!wasmUrl || !workerUrl) {
        throw new VoipResourceError("Remote VOIP resources require both wasmUrl and workerUrl.", {
            code: "VOIP_REMOTE_URLS_INCOMPLETE",
        });
    }
    return downloadManifest({ wasmUrl, workerUrl, loaderUrl }, { allowedResourceHosts, resourceHashes });
};

/** Load bytes/code from a trusted runtime asset package exposing a manifest. */
export const loadVoipResourcesFromPackage = async (packageName, options = {}) => {
    if (!packageName) throw new TypeError("A VOIP runtime package name is required.");
    const module = await import(packageName);
    const manifest = module.voipResources ?? module.default?.voipResources ?? module.default;
    const result = await downloadManifest(manifest, options);
    if (!result) {
        throw new VoipResourceError(`Runtime package ${packageName} does not export a VOIP resource manifest.`, {
            code: "VOIP_RUNTIME_PACKAGE_INVALID",
        });
    }
    return result;
};

const writeManifest = (resourcesPath, manifest, force = false) => {
    const status = inspectVoipResources(resourcesPath);
    if (!status.complete || force) {
        atomicWrite(status.files.worker, Buffer.from(manifest.workerModulesCode));
        atomicWrite(status.files.wasm, Buffer.from(manifest.wasmBinary));
        if (manifest.loaderCode) atomicWrite(status.files.loader, Buffer.from(manifest.loaderCode));
    }
    return inspectVoipResources(resourcesPath);
};

/**
 * Ensure local VOIP resources exist. Resolution order:
 * 1. Existing cache.
 * 2. Explicit provider or a future socket-side manifest.
 * 3. Trusted runtime asset package.
 * 4. Optional WhatsApp Web browser debugger.
 *
 * A normal Baileys socket is not treated as a resource source unless it
 * exposes an explicit fetchVoipResources()/voipResources capability.
 */
export const ensureVoipResources = async ({
    resourcesPath = process.env.MBAILEYS_VOIP_RESOURCES || "call-resources",
    sock,
    resourceProvider,
    runtimePackage,
    resourceUrls,
    debuggerUrl,
    wasmId,
    allowedResourceHosts,
    resourceHashes,
    force = false,
} = {}) => {
    const trustOptions = { allowedResourceHosts, resourceHashes };
    const existing = inspectVoipResources(resourcesPath);
    if (existing.complete && !force) return { ...existing, source: "cache" };

    let manifest = null;
    let source = null;
    if (typeof resourceProvider === "function") {
        manifest = await resourceProvider({ sock });
        source = "provider";
    }
    else if (typeof sock?.fetchVoipResources === "function") {
        manifest = await sock.fetchVoipResources();
        source = "session";
    }
    else if (sock?.voipResources) {
        manifest = sock.voipResources;
        source = "session";
    }
    else if (runtimePackage) {
        manifest = await loadVoipResourcesFromPackage(runtimePackage, trustOptions);
        source = "runtime-package";
    }
    else if (resourceUrls) {
        manifest = await fetchVoipResourcesFromUrls({ ...trustOptions, ...resourceUrls });
        source = "remote-url";
    }
    else if (debuggerUrl || process.env.CALL_CHROME_DEBUGGER_JSON_URL) {
        manifest = await fetchVoipResourcesFromBrowser({ debuggerUrl, wasmId, ...trustOptions });
        source = "browser";
    }

    if (!manifest) {
        const capabilities = inspectSessionVoipResources(sock);
        throw new VoipResourceError(
            "VOIP resources are missing. Provide a trusted runtime package, resource provider, or local browser debugger endpoint.",
            { code: "VOIP_RESOURCES_UNAVAILABLE", capabilities },
        );
    }
    const downloaded = await downloadManifest(manifest, trustOptions);
    if (!downloaded) {
        throw new VoipResourceError("VOIP resource provider returned an empty or invalid manifest.", {
            code: "VOIP_RESOURCE_MANIFEST_INVALID",
        });
    }
    const result = writeManifest(resourcesPath, downloaded, force);
    return { ...result, source };
};
