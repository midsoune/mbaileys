/**
 * Based on @crysnovax/baileys by Crysnovax.
 * Copyright (c) 2026 Crysnovax — @crysnovax/baileys
 * See ../../CRYSNOVAX-LICENSE.txt.
 */
import { existsSync, mkdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { randomBytes } from "node:crypto";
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
    return { wasmUrl, workerUrl, loaderUrl, wasmBinary, workerModulesCode, loaderCode };
};

const atomicWrite = (file, data) => {
    mkdirSync(dirname(file), { recursive: true });
    const temporary = `${file}.tmp-${process.pid}-${randomBytes(5).toString("hex")}`;
    writeFileSync(temporary, data);
    try {
        renameSync(temporary, file);
    }
    catch (error) {
        rmSync(temporary, { force: true });
        throw error;
    }
};

const fetchChecked = async value => {
    const url = assertUrl(value, "VOIP resource URL", ["http:", "https:"]);
    const response = await fetch(url);
    if (!response.ok) {
        throw new VoipResourceError(`HTTP ${response.status} fetching VOIP resource ${url.href}`, {
            code: "VOIP_RESOURCE_HTTP_ERROR",
        });
    }
    return response;
};

const downloadManifest = async manifest => {
    const normalized = normalizeManifest(manifest);
    if (!normalized) return null;
    const result = { ...normalized };
    if (!result.wasmBinary && result.wasmUrl) {
        result.wasmBinary = Buffer.from(await (await fetchChecked(result.wasmUrl)).arrayBuffer());
    }
    if (!result.workerModulesCode && result.workerUrl) {
        result.workerModulesCode = await (await fetchChecked(result.workerUrl)).text();
    }
    if (!result.loaderCode && result.loaderUrl) {
        result.loaderCode = await (await fetchChecked(result.loaderUrl)).text();
    }
    if (!result.wasmBinary || !result.workerModulesCode) {
        throw new VoipResourceError("VOIP resource manifest must provide wasm bytes/URL and worker code/URL.", {
            code: "VOIP_RESOURCE_MANIFEST_INCOMPLETE",
        });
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
} = {}) => {
    const debuggerEndpoint = assertUrl(debuggerUrl, "Chrome debugger URL", ["http:", "https:"], true);
    const targets = await (await fetchChecked(debuggerEndpoint.href)).json();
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
        return downloadManifest(info);
    }
    finally {
        ws.removeAllListeners();
        if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) ws.close();
    }
};

/** Fetch resources from caller-supplied URLs. URLs are never used by default. */
export const fetchVoipResourcesFromUrls = async ({ wasmUrl, workerUrl, loaderUrl } = {}) => {
    if (!wasmUrl || !workerUrl) {
        throw new VoipResourceError("Remote VOIP resources require both wasmUrl and workerUrl.", {
            code: "VOIP_REMOTE_URLS_INCOMPLETE",
        });
    }
    return downloadManifest({ wasmUrl, workerUrl, loaderUrl });
};

/** Load bytes/code from a trusted runtime asset package exposing a manifest. */
export const loadVoipResourcesFromPackage = async packageName => {
    if (!packageName) throw new TypeError("A VOIP runtime package name is required.");
    const module = await import(packageName);
    const manifest = module.voipResources ?? module.default?.voipResources ?? module.default;
    const result = await downloadManifest(manifest);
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
    resourcesPath = process.env.PLOGME_VOIP_RESOURCES || "call-resources",
    sock,
    resourceProvider,
    runtimePackage,
    resourceUrls,
    debuggerUrl,
    wasmId,
    force = false,
} = {}) => {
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
        manifest = await loadVoipResourcesFromPackage(runtimePackage);
        source = "runtime-package";
    }
    else if (resourceUrls) {
        manifest = await fetchVoipResourcesFromUrls(resourceUrls);
        source = "remote-url";
    }
    else if (debuggerUrl || process.env.CALL_CHROME_DEBUGGER_JSON_URL) {
        manifest = await fetchVoipResourcesFromBrowser({ debuggerUrl, wasmId });
        source = "browser";
    }

    if (!manifest) {
        const capabilities = inspectSessionVoipResources(sock);
        throw new VoipResourceError(
            "VOIP resources are missing. Provide a trusted runtime package, resource provider, or local browser debugger endpoint.",
            { code: "VOIP_RESOURCES_UNAVAILABLE", capabilities },
        );
    }
    const downloaded = await downloadManifest(manifest);
    if (!downloaded) {
        throw new VoipResourceError("VOIP resource provider returned an empty or invalid manifest.", {
            code: "VOIP_RESOURCE_MANIFEST_INVALID",
        });
    }
    const result = writeManifest(resourcesPath, downloaded, force);
    return { ...result, source };
};
