import { randomUUID } from "node:crypto";
import { mkdir, open, rename, rm } from "node:fs/promises";
import { dirname, resolve } from "node:path";

const WAV_MAX_DATA_BYTES = 0xFFFFFFFF - 36;
const DEFAULT_MAX_QUEUED_BYTES = 2 * 1024 * 1024;

const makeHeader = (sampleRate, channels, dataBytes) => {
    const header = Buffer.alloc(44);
    header.write("RIFF", 0);
    header.writeUInt32LE(36 + dataBytes, 4);
    header.write("WAVE", 8);
    header.write("fmt ", 12);
    header.writeUInt32LE(16, 16);
    header.writeUInt16LE(1, 20);
    header.writeUInt16LE(channels, 22);
    header.writeUInt32LE(sampleRate, 24);
    header.writeUInt32LE(sampleRate * channels * 2, 28);
    header.writeUInt16LE(channels * 2, 32);
    header.writeUInt16LE(16, 34);
    header.write("data", 36);
    header.writeUInt32LE(dataBytes, 40);
    return header;
};

const writeFully = async (handle, buffer, position) => {
    let offset = 0;
    while (offset < buffer.length) {
        const { bytesWritten } = await handle.write(buffer, offset, buffer.length - offset, position + offset);
        if (bytesWritten <= 0) throw new Error("WAV writer made no forward progress");
        offset += bytesWritten;
    }
};

const toPcm16 = (samples, channels) => {
    const usableSamples = Math.floor(samples.length / channels) * channels;
    const output = Buffer.allocUnsafe(usableSamples * 2);
    for (let i = 0; i < usableSamples; i += 1) {
        const sample = Number(samples[i]);
        const finite = Number.isFinite(sample) ? sample : 0;
        const clamped = Math.max(-1, Math.min(1, finite));
        output.writeInt16LE(clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7FFF), i * 2);
    }
    return output;
};

class WavTrackWriter {
    #direction;
    #path;
    #partialPath;
    #handle;
    #sampleRate;
    #channels;
    #maxQueuedBytes;
    #onError;
    #writeQueue = Promise.resolve();
    #queuedBytes = 0;
    #reservedBytes = 0;
    #writtenBytes = 0;
    #error = null;
    #closed = false;
    #closePromise = null;

    constructor({ direction, path, partialPath, handle, sampleRate, channels, maxQueuedBytes, onError }) {
        this.#direction = direction;
        this.#path = path;
        this.#partialPath = partialPath;
        this.#handle = handle;
        this.#sampleRate = sampleRate;
        this.#channels = channels;
        this.#maxQueuedBytes = maxQueuedBytes;
        this.#onError = onError;
    }

    static async create(options) {
        const partialPath = `${options.path}.part`;
        await mkdir(dirname(options.path), { recursive: true });
        const handle = await open(partialPath, "wx+");
        try {
            await writeFully(handle, makeHeader(options.sampleRate, options.channels, 0), 0);
            return new WavTrackWriter({ ...options, partialPath, handle });
        }
        catch (error) {
            await handle.close().catch(() => { });
            await rm(partialPath, { force: true }).catch(() => { });
            throw error;
        }
    }

    get path() {
        return this.#path;
    }

    write = (samples) => {
        if (this.#closed || this.#error || !samples || typeof samples.length !== "number") return false;
        const pcm = toPcm16(samples, this.#channels);
        if (pcm.length === 0) return true;
        if (this.#reservedBytes + pcm.length > WAV_MAX_DATA_BYTES) {
            this.#fail(new Error("Recording reached the RIFF/WAV 4 GiB limit"));
            return false;
        }
        if (this.#queuedBytes + pcm.length > this.#maxQueuedBytes) {
            this.#fail(new Error(`Recording ${this.#direction} writer exceeded its ${this.#maxQueuedBytes}-byte queue limit`));
            return false;
        }

        const position = 44 + this.#reservedBytes;
        this.#reservedBytes += pcm.length;
        this.#queuedBytes += pcm.length;
        this.#writeQueue = this.#writeQueue
            .then(async () => {
                if (this.#error) return;
                await writeFully(this.#handle, pcm, position);
                this.#writtenBytes += pcm.length;
            })
            .catch((error) => this.#fail(error))
            .finally(() => { this.#queuedBytes -= pcm.length; });
        return true;
    };

    #fail = (error) => {
        if (this.#error) return;
        this.#error = error instanceof Error ? error : new Error(String(error));
        try { this.#onError?.(this.#direction, this.#error); }
        catch { }
    };

    close = () => {
        if (this.#closePromise) return this.#closePromise;
        this.#closed = true;
        this.#closePromise = this.#finalize();
        return this.#closePromise;
    };

    #finalize = async () => {
        try {
            await this.#writeQueue;
            await writeFully(this.#handle, makeHeader(this.#sampleRate, this.#channels, this.#writtenBytes), 0);
        }
        catch (error) {
            this.#fail(error);
        }
        finally {
            await this.#handle.close().catch((error) => this.#fail(error));
        }
        try {
            await rename(this.#partialPath, this.#path);
        }
        catch (error) {
            this.#fail(error);
        }
        return {
            path: this.#path,
            bytesWritten: this.#writtenBytes,
            complete: !this.#error,
            error: this.#error?.message,
        };
    };

    abort = async () => {
        this.#closed = true;
        await this.#writeQueue.catch(() => { });
        await this.#handle.close().catch(() => { });
        await rm(this.#partialPath, { force: true }).catch(() => { });
    };
}

/** Records each direction as an independent PCM16 WAV track without retaining call audio in memory. */
export class CallRecorder {
    #callId;
    #startedAt;
    #sampleRate;
    #channels;
    #formats;
    #writers;
    #closed = false;
    #closePromise = null;

    constructor({ callId, sampleRate, channels, formats, writers }) {
        this.#callId = callId;
        this.#startedAt = new Date();
        this.#sampleRate = sampleRate;
        this.#channels = channels;
        this.#formats = formats;
        this.#writers = writers;
    }

    static create = async ({ directory, callId, sampleRate = 16000, channels = 1, inboundSampleRate = sampleRate, inboundChannels = channels, outboundSampleRate = sampleRate, outboundChannels = channels, maxQueuedBytes = DEFAULT_MAX_QUEUED_BYTES, onError }) => {
        if (typeof directory !== "string" || !directory.trim()) throw new Error("Recording requires an explicit output directory");
        const formats = {
            inbound: { sampleRate: inboundSampleRate, channels: inboundChannels },
            outbound: { sampleRate: outboundSampleRate, channels: outboundChannels },
        };
        for (const format of Object.values(formats)) {
            if (!Number.isInteger(format.sampleRate) || format.sampleRate < 8000 || format.sampleRate > 96000) throw new Error("Recording sample rate must be an integer from 8000 to 96000 Hz");
            if (!Number.isInteger(format.channels) || format.channels < 1 || format.channels > 2) throw new Error("Recording supports one or two PCM channels");
        }
        if (!Number.isInteger(maxQueuedBytes) || maxQueuedBytes < 1) throw new Error("maxQueuedBytes must be a positive integer");

        const outputDirectory = resolve(directory);
        const safeCallId = String(callId).replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64) || "call";
        const base = `call-${new Date().toISOString().replace(/[:.]/g, "-")}-${safeCallId}-${randomUUID()}`;
        const options = { maxQueuedBytes, onError };
        const writers = {};
        try {
            writers.outbound = await WavTrackWriter.create({ ...options, ...formats.outbound, direction: "outbound", path: resolve(outputDirectory, `${base}-outbound.wav`) });
            writers.inbound = await WavTrackWriter.create({ ...options, ...formats.inbound, direction: "inbound", path: resolve(outputDirectory, `${base}-inbound.wav`) });
        }
        catch (error) {
            await Promise.all(Object.values(writers).map((writer) => writer.abort()));
            throw error;
        }
        return new CallRecorder({ callId, sampleRate, channels, formats, writers });
    };

    get paths() {
        return Object.fromEntries(Object.entries(this.#writers).map(([direction, writer]) => [direction, writer.path]));
    }

    write = (direction, samples) => {
        if (this.#closed) return false;
        return this.#writers[direction]?.write(samples) ?? false;
    };

    close = () => {
        if (this.#closePromise) return this.#closePromise;
        this.#closed = true;
        this.#closePromise = this.#finalize();
        return this.#closePromise;
    };

    #finalize = async () => {
        const tracks = await Promise.all(Object.entries(this.#writers).map(async ([direction, writer]) => [direction, await writer.close()]));
        const files = Object.fromEntries(tracks.map(([direction, result]) => [direction, result.path]));
        const bytesWritten = Object.fromEntries(tracks.map(([direction, result]) => [direction, result.bytesWritten]));
        const errors = tracks.filter(([, result]) => !result.complete).map(([direction, result]) => ({ direction, error: result.error }));
        return {
            callId: this.#callId,
            startedAt: this.#startedAt,
            endedAt: new Date(),
            sampleRate: this.#sampleRate,
            channels: this.#channels,
            formats: this.#formats,
            files,
            bytesWritten,
            complete: errors.length === 0,
            errors,
        };
    };
}
