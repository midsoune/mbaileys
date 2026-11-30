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
    inspectSessionVoipResources,
} from "../voip-resources.mjs";

test("VOIP resources can be provisioned, force-refreshed, and reused from cache", async () => {
    const resourcesPath = mkdtempSync(join(tmpdir(), "mbaileys-voip-"));
    let providerCalls = 0;
    try {
        const first = await ensureVoipResources({
            resourcesPath,
            resourceProvider: async () => {
                providerCalls += 1;
                return {
                    wasmBinary: Buffer.from("wasm-v1"),
                    workerModulesCode: "worker-v1",
                    loaderCode: "loader-v1",
                };
            },
        });
        assert.equal(first.source, "provider");
        assert.equal(first.complete, true);
        assert.equal(readFileSync(first.files.wasm, "utf8"), "wasm-v1");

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
                wasmBinary: Buffer.from("wasm-v2"),
                workerModulesCode: "worker-v2",
            }),
        });
        assert.equal(refreshed.source, "provider");
        assert.equal(readFileSync(refreshed.files.wasm, "utf8"), "wasm-v2");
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
