import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { AudioFeeder } from "../audio-feeder.mjs";
import { ActiveCall } from "../index.mjs";
import { SignalingBridge } from "../signaling.mjs";
import {
    ensureVoipResources,
    fetchVoipResourcesFromBrowser,
    fetchVoipResourcesFromUrls,
    inspectSessionVoipResources,
} from "../voip-resources.mjs";
import { createRequire } from "node:module";
const { encodeBinaryNode } = createRequire(import.meta.url)("../../WABinary/encode.js");
const WASM_V1 = Buffer.concat([Buffer.from([0x00, 0x61, 0x73, 0x6d]), Buffer.from("-v1")]);
const WASM_V2 = Buffer.concat([Buffer.from([0x00, 0x61, 0x73, 0x6d]), Buffer.from("-v2")]);

test("VOIP resources can be provisioned, force-refreshed, and reused from cache", async () => {
    const resourcesPath = mkdtempSync(join(tmpdir(), "mbaileys-voip-"));
    let providerCalls = 0;
    try {
        const first = await ensureVoipResources({
            resourcesPath,
            resourceProvider: async () => {
                providerCalls += 1;
                return {
                    wasmBinary: WASM_V1,
                    workerModulesCode: "worker-v1",
                    loaderCode: "loader-v1",
                };
            },
        });
        assert.equal(first.source, "provider");
        assert.equal(first.complete, true);
        assert.deepEqual(readFileSync(first.files.wasm), WASM_V1);

        const cached = await ensureVoipResources({
            resourcesPath,
            resourceProvider: async () => {
                providerCalls += 1;
                throw new Error("cache should not invoke the provider");
            },
        });
        assert.equal(cached.source, "cache");

        const refreshed = await ensureVoipResources({
            resourcesPath,
            force: true,
            resourceProvider: async () => ({
                wasmBinary: WASM_V2,
                workerModulesCode: "worker-v2",
            }),
        });
        assert.equal(refreshed.source, "provider");
        assert.deepEqual(readFileSync(refreshed.files.wasm), WASM_V2);
        assert.equal(providerCalls, 1);
    }
    finally {
        rmSync(resourcesPath, { recursive: true, force: true });
    }
});

test("browser resource discovery only permits a loopback debugger endpoint", async () => {
    await assert.rejects(
        fetchVoipResourcesFromBrowser({ debuggerUrl: "http://example.com/json/list" }),
        error => error.code === "VOIP_DEBUGGER_NOT_LOCAL"
    );
    assert.deepEqual(inspectSessionVoipResources(), {
        supported: false,
        reason: "No Baileys socket was supplied.",
    });
});

test("an active call queues PCM through its live audio feeder", () => {
    const call = new ActiveCall("call-1", { endCall() {}, setMute() {} }, 0);
    assert.throws(() => call.writeAudio(new Float32Array([0.25])), /not ready/);

    let received;
    call._setAudioFeeder({ enqueuePcm: pcm => { received = pcm; } });
    const pcm = new Float32Array([0.25, -0.5]);
    call.writeAudio(pcm);
    assert.equal(received, pcm);

    call._forceEnd("test");
    assert.throws(() => call.writeAudio(pcm), /ended/);
});

test("AudioFeeder emits live PCM queued after capture starts", async () => {
    const emitted = [];
    const source = new PassThrough();
    const feeder = new AudioFeeder(1000, 1, 2, chunk => emitted.push(chunk), source);
    try {
        feeder.start();
        feeder.enqueuePcm(Float32Array.from({ length: 32 }, (_, index) => index / 32));
        await new Promise(resolve => setTimeout(resolve, 50));
        assert.ok(emitted.length > 0);
        assert.deepEqual([...emitted[0]], [0, 1 / 32]);
    }
    finally {
        feeder.stop();
    }
});

test("incoming VoIP offers are acknowledged before reaching the media engine", async () => {
    const events = [];
    const keys = {
        get: async () => ({}),
        set: async () => {},
    };
    const sock = {
        authState: { keys },
        sendNode: async node => { events.push(node); },
    };
    const bridge = new SignalingBridge({ sock });
    await bridge.init();

    try {
        await bridge.processIncomingCall({
            tag: "call",
            attrs: { from: "123456:2@s.whatsapp.net", id: "stanza-1" },
            content: [{
                tag: "offer",
                attrs: {
                    "call-id": "call-1",
                    "call-creator": "123456@s.whatsapp.net",
                    participant: "123456:2@s.whatsapp.net",
                },
                content: [],
            }],
        }, {
            handleSignalingOffer: () => { events.push("offer"); },
        });

        assert.deepEqual(events[0], {
            tag: "receipt",
            attrs: { to: "123456:2@s.whatsapp.net", id: "stanza-1" },
            content: [{
                tag: "offer",
                attrs: { "call-id": "call-1", "call-creator": "123456@s.whatsapp.net" },
            }],
        });
        assert.equal(events[1], "offer");
    }
    finally {
        bridge.dispose();
    }
});

test("remote VOIP resources require HTTPS on a trusted host or a hash pin", async () => {
    await assert.rejects(
        fetchVoipResourcesFromUrls({
            wasmUrl: "http://static.whatsapp.net/whatsapp.wasm",
            workerUrl: "https://static.whatsapp.net/worker-modules.js",
        }),
        error => error.code === "VOIP_RESOURCE_URL_INVALID"
    );
    await assert.rejects(
        fetchVoipResourcesFromUrls({
            wasmUrl: "https://evil.example.com/whatsapp.wasm",
            workerUrl: "https://static.whatsapp.net/worker-modules.js",
        }),
        error => error.code === "VOIP_RESOURCE_HOST_UNTRUSTED"
    );
});

test("a SHA-256 pin mismatch refuses provisioned resources", async () => {
    const resourcesPath = mkdtempSync(join(tmpdir(), "mbaileys-voip-"));
    try {
        await assert.rejects(
            ensureVoipResources({
                resourcesPath,
                resourceHashes: { worker: "0".repeat(64) },
                resourceProvider: async () => ({
                    wasmBinary: WASM_V1,
                    workerModulesCode: "worker-v1",
                }),
            }),
            error => error.code === "VOIP_RESOURCE_HASH_MISMATCH"
        );
    }
    finally {
        rmSync(resourcesPath, { recursive: true, force: true });
    }
});

test("an offer is not sent when destination encryption fails", async () => {
    const sent = [];
    const sock = {
        authState: {
            keys: { get: async () => ({}), set: async () => {} },
            creds: { me: { id: "999@s.whatsapp.net" } },
        },
        logger: { error: () => {} },
        generateMessageTag: () => "tag-1",
        sendNode: async node => { sent.push(node); },
        query: async () => ({ tag: "iq", attrs: {}, content: [] }),
        signalRepository: {
            jidToSignalProtocolAddress: jid => jid,
            validateSession: async () => ({ exists: true }),
            encryptMessage: async () => { throw new Error("encrypt failed"); },
        },
    };
    const bridge = new SignalingBridge({ sock });
    await bridge.init();
    try {
        const payload = Buffer.from(encodeBinaryNode({
            tag: "offer",
            attrs: { "call-id": "call-1" },
            content: [{
                tag: "destination",
                attrs: {},
                content: [{
                    tag: "to",
                    attrs: { jid: "123456:2@s.whatsapp.net" },
                    content: [{ tag: "enc", attrs: { count: "0" }, content: Buffer.from("raw-call-key") }],
                }],
            }],
        }));
        bridge.sendSignaling("123456@s.whatsapp.net", "call-1", payload);
        await new Promise(resolve => setTimeout(resolve, 100));
        assert.deepEqual(sent, []);
    }
    finally {
        bridge.dispose();
    }
});

test("incoming caller identity trusts server from over participant/call-creator", async () => {
    const events = [];
    const sock = {
        authState: { keys: { get: async () => ({}), set: async () => {} } },
        sendNode: async node => { events.push(node); },
    };
    const bridge = new SignalingBridge({
        sock,
        onIncomingOffer: info => { events.push(info); },
    });
    await bridge.init();
    try {
        await bridge.processIncomingCall({
            tag: "call",
            attrs: { from: "111111:2@s.whatsapp.net", id: "stanza-2" },
            content: [{
                tag: "offer",
                attrs: {
                    "call-id": "call-2",
                    "call-creator": "222222@s.whatsapp.net",
                    participant: "222222:1@s.whatsapp.net",
                },
                content: [],
            }],
        }, {
            handleSignalingOffer: offer => { events.push(offer); },
        });
        const offer = events.find(event => event?.peerJid);
        assert.equal(offer.peerJid, "111111:2@s.whatsapp.net");
        const incoming = events.find(event => event?.callerJid);
        assert.equal(incoming.callerJid, "111111:2@s.whatsapp.net");
        const receipt = events.find(event => event?.tag === "receipt");
        assert.equal(receipt.content[0].attrs["call-creator"], "111111@s.whatsapp.net");
    }
    finally {
        bridge.dispose();
    }
});
