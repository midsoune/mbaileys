#!/usr/bin/env node
/**
 * Fetch the current WhatsApp Web VoIP runtime files from the user's own browser.
 * Keep Chrome's DevTools endpoint bound to loopback; it grants browser control.
 *
 * Resource URLs read out of the page are downloaded through
 * fetchVoipResourcesFromBrowser, which requires HTTPS on a WhatsApp host
 * (override with MBAILEYS_VOIP_RESOURCE_HOSTS=host1,*.example.com) or a
 * SHA-256 pin (MBAILEYS_VOIP_WASM_SHA256 / MBAILEYS_VOIP_WORKER_SHA256).
 * The downloaded worker code later runs with full Node privileges.
 */
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { randomBytes } from "node:crypto";
import { pathToFileURL } from "node:url";
import { fetchVoipResourcesFromBrowser } from "./voip-resources.mjs";

const resourceRoot = resolve(process.env.MBAILEYS_VOIP_RESOURCES || "call-resources");
const outputDir = join(resourceRoot, "assets", "wasm");

const atomicWrite = (file, data) => {
    const temporary = `${file}.tmp-${process.pid}-${randomBytes(5).toString("hex")}`;
    writeFileSync(temporary, data, { mode: 0o600 });
    try {
        renameSync(temporary, file);
    }
    catch (error) {
        rmSync(temporary, { force: true });
        throw error;
    }
};

const main = async () => {
    const resources = await fetchVoipResourcesFromBrowser({
        allowedResourceHosts: process.env.MBAILEYS_VOIP_RESOURCE_HOSTS,
        resourceHashes: {
            wasm: process.env.MBAILEYS_VOIP_WASM_SHA256,
            worker: process.env.MBAILEYS_VOIP_WORKER_SHA256,
            loader: process.env.MBAILEYS_VOIP_LOADER_SHA256,
        },
    });
    mkdirSync(outputDir, { recursive: true, mode: 0o700 });
    atomicWrite(join(outputDir, "worker-modules.js"), Buffer.from(resources.workerModulesCode));
    console.log(`Saved worker-modules.js (${resources.workerModulesCode.length} characters)`);
    atomicWrite(join(outputDir, "whatsapp.wasm"), Buffer.from(resources.wasmBinary));
    console.log(`Saved whatsapp.wasm (${resources.wasmBinary.length} bytes) to ${outputDir}`);
    if (resources.loaderCode) {
        atomicWrite(join(outputDir, "loader.js"), Buffer.from(resources.loaderCode));
        console.log(`Saved loader.js (${resources.loaderCode.length} characters)`);
    }
    console.log("These runtime resources are local-only; do not commit or redistribute them.");
};

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
    main().catch((error) => {
        console.error(`VoIP resource download failed: ${error.message}`);
        process.exitCode = 1;
    });
}
