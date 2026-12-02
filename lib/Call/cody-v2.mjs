/**
 * Same-socket VoIP orchestration for CODY V2.
 * Based on baileys by .
 * Copyright (c) 2026  — baileys.
 * See ../../-LICENSE.txt.
 */
import { EventEmitter } from "node:events";
import { VoipClient } from "./index.mjs";

export const codyV2Boolean = (value, fallback = false) => {
    if (value === undefined || value === null || value === "") return fallback;
    return ["1", "true", "yes", "on"].includes(String(value).trim().toLowerCase());
};

export class CodyV2VoipClient extends EventEmitter {
    #client;
    #config;
    #bound = false;
    #activeCalls = new Map();
    #answeringCalls = new Set();
    #onIncoming;
    #onEnded;

    constructor(config = {}) {
        super();
        if (!config.sock) {
            throw new Error("CodyV2VoipClient requires the existing CODY socket as { sock }.");
        }
        this.#config = { ...config };
        this.#client = config.client || new VoipClient(config);
        this.#onIncoming = info => this.#handleIncoming(info);
        this.#onEnded = info => this.#handleEnded(info);
    }

    get client() {
        return this.#client;
    }

    get activeCalls() {
        return [...this.#activeCalls.values()];
    }

    connect = async () => {
        this.#bindListeners();
        try {
            await this.#client.connect();
            this.emit("ready", { client: this.#client });
            return this;
        }
        catch (error) {
            this.#unbindListeners();
            throw error;
        }
    };

    disconnect = async () => {
        this.#unbindListeners();
        await this.#client.disconnect();
        this.#activeCalls.clear();
        this.#answeringCalls.clear();
    };

    answerIncomingCall = async (callId, options = {}) => {
        const call = await this.#client.answerIncomingCall(callId, options);
        this.#trackCall(callId, call);
        return call;
    };

    rejectIncomingCall = callId => this.#client.rejectIncomingCall(callId);

    #bindListeners = () => {
        if (this.#bound) return;
        this.#client.on("incomingCall", this.#onIncoming);
        this.#client.on("incomingCallEnded", this.#onEnded);
        this.#bound = true;
    };

    #unbindListeners = () => {
        if (!this.#bound) return;
        this.#client.off("incomingCall", this.#onIncoming);
        this.#client.off("incomingCallEnded", this.#onEnded);
        this.#bound = false;
    };

    #trackCall = (callId, call) => {
        this.#activeCalls.set(callId, call);
        call.once("ended", () => this.#activeCalls.delete(callId));
    };

    #handleIncoming = info => {
        this.emit("incomingCall", info);
        const autoAnswer = this.#config.autoAnswer ??
            codyV2Boolean(process.env.CODYV2_VOIP_AUTO_ANSWER, false);
        if (!autoAnswer || (info?.isVideo && this.#config.answerVideo !== true) ||
            this.#answeringCalls.has(info?.callId)) {
            return;
        }

        this.#answeringCalls.add(info.callId);
        void this.answerIncomingCall(info.callId, this.#config.answerOptions || {})
            .then(call => {
                this.emit("callAnswered", call, info);
            })
            .catch(error => {
                this.emit("answerError", error, info);
            })
            .finally(() => {
                this.#answeringCalls.delete(info.callId);
            });
    };

    #handleEnded = info => {
        if (info?.callId) this.#activeCalls.delete(info.callId);
        this.emit("incomingCallEnded", info);
    };
}

export const createCodyV2VoipClient = config => new CodyV2VoipClient(config);
