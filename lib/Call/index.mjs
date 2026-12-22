/**
 * baileys-caller — WhatsApp voice calling for Node.js.
 *
 * Wraps WhatsApp Web's official VoIP WASM stack and routes signaling through
 * Baileys. Public surface:
 *
 *   const client = new VoipClient({ authDir })
 *   await client.connect()
 *   const call = await client.call("12345678901", { audioSource: "./hi.mp3" })
 *
 * Based on baileys by  (VoIP resource and live audio updates).
 * Copyright (c) 2026  — baileys.
 * See ../../-LICENSE.txt.
 * @author baileys
 */
import { EventEmitter } from "node:events";
import { randomBytes, createHmac } from "node:crypto";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { WasmEngine } from "./wasm-engine.mjs";
import { RelayRtcTransport } from "./relay-transport.mjs";
import { SignalingBridge } from "./signaling.mjs";
import { AudioFeeder } from "./audio-feeder.mjs";
import { VideoFeeder } from "./video-feeder.mjs";
import { CallRecorder } from "./audio-recorder.mjs";
import { CallState } from "./types.mjs";
import { ensureVoipResources } from "./voip-resources.mjs";
export { CallState } from "./types.mjs";
export {
    VOIP_RESOURCE_FILES,
    VoipResourceError,
    ensureVoipResources,
    fetchVoipResourcesFromBrowser,
    fetchVoipResourcesFromUrls,
    inspectSessionVoipResources,
    inspectVoipResources,
    loadVoipResourcesFromPackage,
} from "./voip-resources.mjs";
export {
    CodyV2VoipClient,
    createCodyV2VoipClient,
    codyV2Boolean,
} from "./cody-v2.mjs";
const SHA256_LEN = 32;
const loadBaileys = async () => {
    try {
        return await import("../index.js");
    }
    catch (error) {
        throw new Error("Could not load the local Baileys implementation for VoIP.", { cause: error });
    }
};
const toBareJid = (jid) => {
    if (!jid)
        return jid;
    const at = jid.indexOf("@");
    if (at < 0)
        return jid;
    const user = jid.slice(0, at).split(":")[0];
    return `${user}@${jid.slice(at + 1)}`;
};
const computeHkdf = (key, salt, info, length) => {
    const effectiveSalt = salt && salt.length > 0 ? Buffer.from(salt) : Buffer.alloc(SHA256_LEN, 0);
    const prk = createHmac("sha256", effectiveSalt).update(key).digest();
    const blocks = Math.ceil(length / SHA256_LEN);
    const okm = Buffer.alloc(blocks * SHA256_LEN);
    let prev = Buffer.alloc(0);
    for (let i = 1; i <= blocks; i += 1) {
        prev = createHmac("sha256", prk)
            .update(prev)
            .update(info)
            .update(Buffer.from([i]))
            .digest();
        prev.copy(okm, (i - 1) * SHA256_LEN);
    }
    return new Uint8Array(okm.buffer, okm.byteOffset, length);
};
const computeHmacSha256 = (data, key) => {
    const result = createHmac("sha256", Buffer.from(key)).update(data).digest();
    return new Uint8Array(result.buffer, result.byteOffset, result.byteLength);
};
const isCallReceiptNode = (node) => {
    if (node?.tag !== "receipt")
        return false;
    const child = Array.isArray(node.content) ? node.content[0] : null;
    return !!(child?.attrs?.["call-id"] || child?.attrs?.call_id);
};
const isVideoSource = (source) => !!source && typeof source[Symbol.asyncIterator] === "function";
const VIDEO_UPGRADE_TIMEOUT_MS = 5000;
/** A live or recently-ended call. */
export class ActiveCall extends EventEmitter {
    callId;
    engine;
    #state = CallState.Idle;
    #endResolver;
    #endPromise;
    #endTimer = null;
    #ended = false;
    #recorder = null;
    #recordingDone = Promise.resolve(undefined);
    #videoUpgradeHandler = null;
    _audioFeeder = null;
    direction;
    peerJid;
    isVideo = false;
    /** @internal mirrors the source path for the audio feeder */
    _audioSource = "silence";
    /** @internal async iterable of raw NV12 frames */
    _videoSource = null;
    constructor(callId, engine, durationMs, { direction = "outgoing", peerJid = "" } = {}) {
        super();
        this.callId = callId;
        this.engine = engine;
        this.direction = direction;
        this.peerJid = peerJid;
        this.#endPromise = new Promise((res) => { this.#endResolver = res; });
        if (durationMs > 0) {
            this.#endTimer = setTimeout(() => this.end(), durationMs);
        }
    }
    get state() { return this.#state; }
    get recordingDone() { return this.#recordingDone; }
    /** @internal */
    _startDurationTimer = (durationMs) => {
        if (durationMs > 0 && !this.#ended && !this.#endTimer) {
            this.#endTimer = setTimeout(() => this.end(), durationMs);
        }
    };
    end = () => {
        if (this.#ended)
            return;
        if (this.#endTimer) {
            clearTimeout(this.#endTimer);
            this.#endTimer = null;
        }
        try {
            this.engine.endCall(0, true);
        }
        catch { }
        this._forceEnd("hangup");
    };
    mute = (muted) => {
        try {
            this.engine.setMute(muted);
        }
        catch { }
    };
    /** Queue interleaved Float32 PCM for playback on this active call. */
    writeAudio = (pcm) => {
        if (this.#ended)
            throw new Error("Cannot write audio after the call has ended.");
        if (!this._audioFeeder)
            throw new Error("Call audio playback is not ready yet.");
        this._audioFeeder.enqueuePcm(pcm);
    };
    /** Request enabling local video on this active audio call. */
    requestVideoUpgrade = (videoSource) => {
        if (!this.#videoUpgradeHandler)
            return Promise.reject(new Error("Video upgrade is not available for this call."));
        return this.#videoUpgradeHandler(videoSource);
    };
    /** @internal */
    _setVideoUpgradeHandler = (handler) => { this.#videoUpgradeHandler = handler; };
    /** @internal */
    _setAudioFeeder = (feeder) => { this._audioFeeder = feeder; };
    waitForEnd = () => this.#endPromise;
    waitForRecording = () => this.#recordingDone;
    /** @internal — called by VoipClient on WASM call-state change */
    _updateState = (state) => {
        this.#state = state;
        if (state === CallState.PreacceptReceived)
            this.emit("ringing");
        else if (state === CallState.Active)
            this.emit("connected");
        else if (state === CallState.Idle || state === CallState.Ending) {
            this._forceEnd("ended");
        }
    };
    /** @internal */
    _emitAudio = (pcm) => { this.emit("audio", pcm); };
    /** @internal */
    _emitVideoFrame = (frame) => { this.emit("videoFrame", frame); };
    /** @internal */
    _emitVideoError = (error) => { this.emit("videoError", error); };
    /** @internal */
    _attachRecorder = (recorder) => { this.#recorder = recorder; };
    /** @internal */
    _recordAudio = (direction, pcm) => { this.#recorder?.write(direction, pcm); };
    /** @internal */
    _emitRecordingError = (direction, error) => { this.emit("recordingError", { callId: this.callId, direction, error }); };
    /** @internal */
    _forceEnd = (reason) => {
        if (this.#ended)
            return;
        this.#ended = true;
        this.#state = CallState.Ending;
        if (this.#endTimer) {
            clearTimeout(this.#endTimer);
            this.#endTimer = null;
        }
        const recorder = this.#recorder;
        this.#recorder = null;
        this._videoSource = null;
        this._audioFeeder = null;
        this.#recordingDone = recorder?.close?.() ?? Promise.resolve(undefined);
        this.#recordingDone.then((result) => {
            if (result) this.emit("recordingComplete", result);
        }).catch((error) => this._emitRecordingError("both", error));
        this.emit("ended", reason);
        this.#endResolver(reason);
    };
}
/** Top-level client. Connects to WhatsApp, places calls, and can answer incoming voice calls. */
export class VoipClient extends EventEmitter {
    #config;
    #engine = null;
    #relay = null;
    #signaling = null;
    #sock = null;
    #activeCall = null;
    #incomingCalls = new Map();
    #pendingVideoUpgrade = null;
    #recordingFinalizers = new Set();
    #creatingCall = false;
    #baileys = null;
    #ownsSocket = true;
    #callNodeHandler = null;
    #receiptNodeHandler = null;
    // Capture state populated when WASM negotiates audio params
    #capturePtr = 0;
    #captureChunkBytes = 0;
    #captureSampleRate = 16000;
    #captureChannels = 1;
    #captureFramesPerChunk = 320;
    #playbackSampleRate = 16000;
    #playbackChannels = 1;
    #feeder = null;
    #videoFeeder = null;
    constructor(config) {
        super();
        this.#config = config;
        this.#ownsSocket = !config.sock;
    }
    /** Connect to WhatsApp and bring up the WASM VoIP stack. */
    connect = async () => {
        const resourcesPath = this.#config.resourcesPath ?? process.env.MBAILEYS_VOIP_RESOURCES ?? "call-resources";
        if (this.#config.autoFetchResources) {
            await ensureVoipResources({
                resourcesPath,
                sock: this.#config.sock,
                resourceProvider: this.#config.resourceProvider,
                runtimePackage: this.#config.runtimePackage,
                resourceUrls: this.#config.resourceUrls,
                debuggerUrl: this.#config.debuggerUrl,
                wasmId: this.#config.wasmId,
                allowedResourceHosts: this.#config.allowedResourceHosts,
                resourceHashes: this.#config.resourceHashes,
            });
        }
        const wasmPath = this.#config.wasmPath ? resolve(this.#config.wasmPath) : resourcesPath ? join(resolve(resourcesPath), "assets", "wasm", "whatsapp.wasm") : undefined;
        const workerPath = resourcesPath ? join(resolve(resourcesPath), "assets", "wasm", "worker-modules.js") : undefined;
        if (!this.#config.wasmBinary && (!wasmPath || !existsSync(wasmPath))) {
            throw new Error("VoIP WASM is not available. Set resourcesPath or MBAILEYS_VOIP_RESOURCES to a directory containing assets/wasm/whatsapp.wasm.");
        }
        if (!this.#config.workerModulesCode && (!workerPath || !existsSync(workerPath))) {
            throw new Error("VoIP worker-modules.js is not available. Set resourcesPath or pass workerModulesCode.");
        }
        if (this.#config.recording && (typeof this.#config.recording !== "object" || !this.#config.recording.directory)) {
            throw new Error("Automatic recording requires recording.directory; omit recording to keep recording disabled.");
        }
        try {
            await import("@roamhq/wrtc");
        }
        catch (error) {
            throw new Error("VoIP media requires the optional @roamhq/wrtc peer dependency (install @roamhq/wrtc@^0.10.0).", { cause: error });
        }
        this.#baileys = await loadBaileys();
        if (this.#config.sock) {
            if (!this.#config.sock.authState?.creds?.me || !this.#config.sock.ws) {
                throw new Error("Pass a connected Baileys socket with authState and ws available.");
            }
            this.#sock = this.#config.sock;
        }
        else {
            const { useMultiFileAuthState, default: makeWASocket, DisconnectReason } = this.#baileys;
            const makeSocket = this.#baileys.makeWASocket ??
                (typeof makeWASocket === "function" ? makeWASocket : makeWASocket?.default) ??
                this.#baileys;
            if (!this.#config.authDir) {
                throw new Error("authDir is required when no existing sock is provided.");
            }
            const authDir = resolve(this.#config.authDir);
            const { state, saveCreds } = await useMultiFileAuthState(authDir);
            const silentLogger = {
                level: "silent",
                child: () => silentLogger,
                trace: () => { },
                debug: () => { },
                info: () => { },
                warn: () => { },
                error: () => { },
                fatal: () => { },
            };
            const createSocket = () => makeSocket({ auth: state, emitOwnEvents: true, logger: silentLogger });
            await new Promise((resolveOpen, rejectOpen) => {
                let opened = false;
                let retries = 0;
                const maxRetries = 5;
                const connectSocket = () => {
                    this.#sock = createSocket();
                    this.#sock.ev.on("creds.update", saveCreds);
                    this.#sock.ev.on("connection.update", (update) => {
                        if (update.qr) {
                            // The QR string is a pairing credential: render it
                            // as a scannable code only, never log it raw (logs
                            // get copied/shared; anyone with it can link).
                            void import("qrcode-terminal")
                                .then((qrt) => (qrt.default ?? qrt).generate(update.qr, { small: true }))
                                .catch(() => {
                                    console.log("Pairing QR received but qrcode-terminal is not installed; install it to display the code (the raw QR is not printed).");
                                });
                        }
                        if (update.connection === "open") {
                            opened = true;
                            resolveOpen();
                            return;
                        }
                        if (update.connection === "close" && !opened) {
                            const statusCode = update.lastDisconnect?.error?.output?.statusCode;
                            const shouldReconnect = statusCode === 515 || statusCode === DisconnectReason?.restartRequired;
                            if (shouldReconnect && retries < maxRetries) {
                                retries += 1;
                                this.#sock?.end?.();
                                setTimeout(connectSocket, 1000);
                            }
                            else {
                                rejectOpen(update.lastDisconnect?.error ?? new Error("socket closed before open"));
                            }
                        }
                    });
                };
                connectSocket();
            });
        }
        this.#signaling = new SignalingBridge({
            sock: this.#sock,
            onIncomingOffer: (info) => this.#handleIncomingOffer(info),
            onIncomingEnded: (callId, reason) => this.#handleIncomingEnded(callId, reason),
            onVideoState: (info) => this.#handleVideoState(info),
        });
        await this.#signaling.init();
        this.#relay = new RelayRtcTransport({
            onTransportMessage: (data, ip, port) => this.#engine?.handleOnTransportMessage(data, ip, port),
            onIceRtt: (rttMs, ip, port) => this.#engine?.updateIceRtt(rttMs, ip, port),
        });
        this.#engine = new WasmEngine({
            resourcesPath,
            wasmPath: this.#config.wasmPath,
            wasmBinary: this.#config.wasmBinary,
            workerModulesCode: this.#config.workerModulesCode,
            loaderCode: this.#config.loaderCode,
            resourceHashes: this.#config.resourceHashes,
            callbacks: {
                onSignalingXmpp: (peerJid, callId, xmlPayload) => this.#signaling.sendSignaling(peerJid, callId, xmlPayload),
                onCallEvent: (eventType, eventData) => this.#handleCallEvent(eventType, eventData),
                sendDataToRelay: (data, ip, port) => this.#relay.send(data, ip, port),
                onAudioCaptureInit: (config) => this.#handleAudioCaptureInit(config),
                onAudioCaptureStart: () => this.#handleAudioCaptureStart(),
                onAudioCaptureStop: () => this.#handleAudioCaptureStop(),
                onAudioPlaybackInit: (config) => this.#handleAudioPlaybackInit(config),
                onAudioPlaybackData: (audioData) => {
                    const pcm = new Float32Array(audioData);
                    this.#activeCall?._recordAudio("inbound", pcm);
                    this.#activeCall?._emitAudio(pcm);
                },
                onVideoCaptureStart: () => this.#handleVideoCaptureStart(),
                onVideoCaptureStop: () => this.#handleVideoCaptureStop(),
                onVideoFrame: (frame) => this.#activeCall?._emitVideoFrame(frame),
                cryptoHkdf: computeHkdf,
                hmacSha256: computeHmacSha256,
            },
        });
        await this.#engine.initialize();
        this.#signaling.attachEngine(this.#engine);
        const selfPnJid = this.#sock.authState.creds.me?.id;
        const selfLidJid = this.#sock.authState.creds.me?.lid;
        this.#engine.initVoipStack(selfPnJid, toBareJid(selfPnJid), selfLidJid);
        await this.#engine.waitForVoipStackReady();
        try {
            this.#engine.updateNetworkMedium(2, 0);
        }
        catch { }
        this.#callNodeHandler = (node) => {
            this.#signaling.processIncomingCall(node, this.#engine, this.#activeCall?.callId ?? "");
        };
        this.#receiptNodeHandler = (node) => {
            if (!isCallReceiptNode(node))
                return;
            this.#signaling.processIncomingReceipt(node, this.#engine, this.#activeCall?.callId ?? "");
        };
        this.#sock.ws.on("CB:call", this.#callNodeHandler);
        this.#sock.ws.on("CB:receipt", this.#receiptNodeHandler);
    };
    /** Place an outbound audio or video call. */
    call = async (phoneNumber, opts = {}) => {
        if (!this.#engine || !this.#signaling)
            throw new Error("Not connected. Call connect() first.");
        if (this.#activeCall)
            throw new Error("A call is already active.");
        const targetNumber = phoneNumber.replace(/\D/g, "");
        const isVideo = Boolean(opts.isVideo || opts.videoSource);
        if (isVideo && !isVideoSource(opts.videoSource))
            throw new Error("Outgoing video calls require videoSource, an async iterable of raw NV12 frames.");
        const targetPnJid = `${targetNumber}@s.whatsapp.net`;
        const durationMs = opts.durationMs ?? 120_000;
        const audioSource = opts.audioSource ?? "silence";
        const peerLid = await this.#signaling.resolveLid(targetPnJid);
        if (!peerLid)
            throw new Error(`Could not resolve LID for ${targetPnJid}`);
        for (const jid of [targetPnJid, peerLid]) {
            try {
                await this.#sock.presenceSubscribe(jid);
            }
            catch { }
        }
        await new Promise((r) => setTimeout(r, 750));
        const peerDeviceJids = await this.#signaling.discoverPeerDevices(peerLid);
        const deviceList = peerDeviceJids.length ? peerDeviceJids : [toBareJid(peerLid)];
        await this.#signaling.ensureSessionsForPeers(deviceList);
        await new Promise((r) => setTimeout(r, 500));
        await this.#signaling.issueTcToken(peerLid);
        const tcToken = await this.#signaling.ensureTcToken(peerLid, targetPnJid);
        const callId = ("00" + randomBytes(16).toString("hex").slice(2)).toUpperCase();
        const call = await this.#createActiveCall(callId, peerLid, "outgoing", { ...opts, audioSource, durationMs });
        try {
            this.#engine.startCall({
                peerJid: peerLid,
                peerPn: targetPnJid,
                peerList: deviceList,
                callId,
                isVideo,
                isLidCall: true,
                isFromDialer: false,
                extraData: tcToken,
            });
        }
        catch (error) {
            call._forceEnd("call_start_failed");
            throw error;
        }
        return call;
    };
    /** Answer a pending incoming audio or video call after receiving the `incomingCall` event. */
    answerIncomingCall = async (callId, opts = {}) => {
        if (!this.#engine || !this.#signaling)
            throw new Error("Not connected. Call connect() first.");
        if (this.#activeCall || this.#creatingCall)
            throw new Error("A call is already active or being prepared.");
        const incoming = this.#incomingCalls.get(callId);
        if (!incoming)
            throw new Error(`No pending incoming call with ID ${callId}`);
        if (opts.videoSource && !isVideoSource(opts.videoSource))
            throw new Error("videoSource must be an async iterable of raw NV12 frames.");
        if (!incoming.isVideo && (opts.isVideo || opts.videoSource))
            throw new Error("Video cannot be added to an incoming audio call; WhatsApp requires a separate video-upgrade signaling handshake.");
        if (opts.isVideo && !isVideoSource(opts.videoSource))
            throw new Error("Enabling local video requires videoSource, an async iterable of raw NV12 frames.");
        const call = await this.#createActiveCall(callId, incoming.peerJid, "incoming", { ...opts, isVideo: incoming.isVideo });
        if (!this.#incomingCalls.has(callId)) {
            call._forceEnd("incoming_call_ended");
            throw new Error("The incoming call ended before it could be answered.");
        }
        call._updateState(CallState.ReceivedCall);
        try {
            this.#engine.acceptCall(true, Boolean(incoming.isVideo && opts.videoSource));
            this.#incomingCalls.delete(callId);
            if (call.state === CallState.ReceivedCall)
                call._updateState(CallState.AcceptSent);
            return call;
        }
        catch (error) {
            call._forceEnd("answer_failed");
            throw error;
        }
    };
    /** Reject a pending incoming call. */
    rejectIncomingCall = (callId) => {
        if (!this.#engine || !this.#signaling)
            throw new Error("Not connected. Call connect() first.");
        if (!this.#incomingCalls.has(callId))
            throw new Error(`No pending incoming call with ID ${callId}`);
        this.#engine.rejectCall();
        this.#incomingCalls.delete(callId);
    };
    /** Tear down the WhatsApp socket and release resources. */
    disconnect = async () => {
        const activeCall = this.#activeCall;
        activeCall?._forceEnd("disconnect");
        if (activeCall)
            await activeCall.waitForRecording();
        await Promise.allSettled([...this.#recordingFinalizers]);
        this.#activeCall = null;
        this.#incomingCalls.clear();
        if (this.#callNodeHandler)
            this.#sock?.ws?.off?.("CB:call", this.#callNodeHandler);
        if (this.#receiptNodeHandler)
            this.#sock?.ws?.off?.("CB:receipt", this.#receiptNodeHandler);
        this.#signaling?.dispose?.();
        await this.#relay?.closeAll();
        await this.#engine?.destroy();
        if (this.#ownsSocket)
            this.#sock?.end?.();
        this.#engine = null;
        this.#relay = null;
        this.#signaling = null;
        this.#sock = null;
        this.#callNodeHandler = null;
        this.#receiptNodeHandler = null;
    };
    // ─── private ──────────────────────────────────────────────────────────────
    #handleCallEvent = (eventType, eventData) => {
        if (eventType === 16 && eventData) {
            try {
                const parsed = JSON.parse(eventData);
                const info = parsed.call_info ?? parsed.callInfo ?? {};
                const callState = Number(info.call_state ?? info.callState ?? 0);
                const eventCallId = String(info.call_id ?? info.callId ?? parsed.call_id ?? parsed.callId ?? "");
                if (this.#activeCall && (!eventCallId || eventCallId === this.#activeCall.callId))
                    this.#activeCall._updateState(callState);
            }
            catch { }
        }
        else if (eventType === 156 && eventData) {
            try {
                const update = JSON.parse(eventData);
                this.#relay?.updateRelayList(update);
            }
            catch { }
        }
        else if (eventType === 2) {
            this.#activeCall?._forceEnd("remote_end");
        }
    };
    #handleVideoState = (info) => {
        const pending = this.#pendingVideoUpgrade;
        if (this.#activeCall?.callId !== info.callId)
            return;
        const state = Number(info.state);
        if (state === 4) {
            if (pending?.call === this.#activeCall) this.#settleVideoUpgrade("accepted");
        }
        else if (!pending || pending.call.callId !== info.callId) return;
        else if (state === 5) this.#settleVideoUpgrade("rejected");
        else if (state === 7) this.#settleVideoUpgrade("rejected_by_timeout");
        else if (state === 8 || state === 9) this.#settleVideoUpgrade("cancelled");
        else if (state === 20) this.#settleVideoUpgrade("failed");
    };
    #requestVideoUpgrade = (call, videoSource) => {
        if (!this.#engine || this.#activeCall !== call || call.state !== CallState.Active)
            return Promise.reject(new Error("Video upgrade requires an active call."));
        if (call.isVideo)
            return Promise.reject(new Error("This call already has video enabled."));
        if (this.#pendingVideoUpgrade)
            return Promise.reject(new Error("A video upgrade is already pending."));
        if (!isVideoSource(videoSource))
            return Promise.reject(new Error("videoSource must be an async iterable of raw NV12 frames."));

        call._videoSource = videoSource;
        return new Promise((resolve) => {
            const timer = setTimeout(() => this.#settleVideoUpgrade("timeout"), VIDEO_UPGRADE_TIMEOUT_MS);
            timer.unref?.();
            this.#pendingVideoUpgrade = { call, resolve, timer };
            try {
                const result = this.#engine.requestVideoUpgrade();
                if (result && typeof result.then === "function") {
                    result.catch((error) => {
                        if (this.#pendingVideoUpgrade?.call !== call) return;
                        this.#settleVideoUpgrade("failed");
                        call._emitVideoError(error instanceof Error ? error : new Error(String(error)));
                    });
                }
            }
            catch (error) {
                this.#settleVideoUpgrade("failed");
                call._emitVideoError(error instanceof Error ? error : new Error(String(error)));
            }
        });
    };
    #settleVideoUpgrade = (result) => {
        const pending = this.#pendingVideoUpgrade;
        if (!pending)
            return;
        this.#pendingVideoUpgrade = null;
        clearTimeout(pending.timer);
        if (result === "accepted") pending.call.isVideo = true;
        else pending.call._videoSource = null;
        pending.resolve(result);
    };
    #handleAudioCaptureInit = (config) => {
        if (!this.#engine)
            return;
        this.#captureSampleRate = config.sampleRate || 16000;
        this.#captureChannels = config.channels || 1;
        this.#captureFramesPerChunk = config.framesPerChunk || 320;
        const chunkSamples = this.#captureFramesPerChunk * this.#captureChannels;
        this.#captureChunkBytes = chunkSamples * Float32Array.BYTES_PER_ELEMENT;
        this.#capturePtr = this.#engine.malloc(this.#captureChunkBytes);
    };
    #handleAudioPlaybackInit = (config) => {
        this.#playbackSampleRate = config.sampleRate || 16000;
        this.#playbackChannels = config.channels || 1;
    };
    #handleAudioCaptureStart = () => {
        if (!this.#engine || !this.#capturePtr)
            return;
        const audioSource = this.#activeCall?._audioSource ?? "silence";
        this.#feeder = new AudioFeeder(this.#captureSampleRate, this.#captureChannels, this.#captureFramesPerChunk, (chunk) => {
            this.#activeCall?._recordAudio("outbound", chunk);
            if (this.#engine && this.#capturePtr)
                this.#engine.sendAudioData(chunk, this.#capturePtr);
        }, audioSource);
        this.#activeCall?._setAudioFeeder(this.#feeder);
        this.#feeder.start();
    };
    #handleAudioCaptureStop = () => {
        this.#feeder?.stop();
        this.#activeCall?._setAudioFeeder(null);
        this.#feeder = null;
        if (this.#engine && this.#capturePtr) {
            try {
                this.#engine.free(this.#capturePtr);
            }
            catch { }
            this.#capturePtr = 0;
        }
    };
    #handleVideoCaptureStart = () => {
        this.#handleVideoCaptureStop();
        const call = this.#activeCall;
        if (!call?._videoSource || !this.#engine) {
            const error = new Error("The WASM runtime requested local video capture, but no videoSource is configured.");
            call?._emitVideoError(error);
            this.emit("videoError", { callId: call?.callId ?? "", error });
            return;
        }
        this.#videoFeeder = new VideoFeeder(call._videoSource, (frame) => this.#engine?.sendVideoFrame(frame), (error) => {
            call._emitVideoError(error);
            this.emit("videoError", { callId: call.callId, error });
        });
        this.#videoFeeder.start();
    };
    #handleVideoCaptureStop = () => {
        this.#videoFeeder?.stop();
        this.#videoFeeder = null;
    };
    #handleIncomingOffer = (info) => {
        if (this.#activeCall || !info?.callId || this.#incomingCalls.has(info.callId))
            return;
        const incoming = Object.freeze({
            callId: String(info.callId),
            peerJid: String(info.peerJid ?? ""),
            callerJid: String(info.callerJid ?? info.peerJid ?? ""),
            isVideo: Boolean(info.isVideo),
        });
        this.#incomingCalls.set(incoming.callId, incoming);
        this.emit("incomingCall", incoming);
    };
    #handleIncomingEnded = (callId, reason) => {
        if (!this.#incomingCalls.delete(callId))
            return;
        this.emit("incomingCallEnded", { callId, reason });
    };
    #createActiveCall = async (callId, peerJid, direction, options = {}) => {
        if (this.#activeCall || this.#creatingCall)
            throw new Error("A call is already active or being prepared.");
        this.#creatingCall = true;
        try {
            const durationMs = options.durationMs ?? 120_000;
            const call = new ActiveCall(callId, this.#engine, 0, { direction, peerJid });
            call._setVideoUpgradeHandler((videoSource) => this.#requestVideoUpgrade(call, videoSource));
            call._audioSource = options.audioSource ?? "silence";
            call._videoSource = options.videoSource ?? null;
            call.isVideo = Boolean(options.isVideo || options.videoSource);
            await this.#prepareRecording(call, options);
            call._startDurationTimer(durationMs);
            this.#activeCall = call;
            call.on("recordingComplete", (result) => {
                try { this.emit("recordingComplete", result); }
                catch { }
            });
            call.on("recordingError", (details) => {
                try { this.emit("recordingError", details); }
                catch { }
            });
            call.once("ended", () => {
                if (this.#pendingVideoUpgrade?.call === call)
                    this.#settleVideoUpgrade("cancelled");
                this.#handleVideoCaptureStop();
                if (this.#activeCall === call)
                    this.#activeCall = null;
                const finalizer = call.waitForRecording();
                this.#recordingFinalizers.add(finalizer);
                void finalizer.finally(() => this.#recordingFinalizers.delete(finalizer)).catch(() => { });
            });
            return call;
        }
        finally {
            this.#creatingCall = false;
        }
    };
    #prepareRecording = async (call, options) => {
        const config = this.#config.recording;
        if (!config || options.recording === false)
            return;
        const recorder = await CallRecorder.create({
            directory: config.directory,
            callId: call.callId,
            sampleRate: this.#captureSampleRate,
            channels: this.#captureChannels,
            outboundSampleRate: this.#captureSampleRate,
            outboundChannels: this.#captureChannels,
            inboundSampleRate: this.#playbackSampleRate,
            inboundChannels: this.#playbackChannels,
            maxQueuedBytes: config.maxQueuedBytes,
            onError: (direction, error) => call._emitRecordingError(direction, error),
        });
        call._attachRecorder(recorder);
        try { this.emit("recordingStarted", { callId: call.callId, files: recorder.paths }); }
        catch { }
    };
}
