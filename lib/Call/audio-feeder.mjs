/**
 * Audio feeder adapted from baileys-caller (ShellTear, MIT).
 * Supports FFmpeg file/lavfi inputs and live Float32 PCM Readable streams.
 * Based on @crysnovax/baileys by Crysnovax.
 * Copyright (c) 2026 Crysnovax — @crysnovax/baileys.
 * See ../../CRYSNOVAX-LICENSE.txt.
 */
import { spawn } from "node:child_process";

const LOW_WATERMARK_CHUNKS = 16;
const MAX_QUEUED_CHUNKS = 1024;
const DEFAULT_WARMUP_MS = 100;

export class AudioFeeder {
    sampleRate;
    channels;
    framesPerChunk;
    onChunk;
    source;
    #proc = null;
    #sourceStream = null;
    #streamListeners = null;
    #pending = Buffer.alloc(0);
    #queue = [];
    #emitTimer = null;
    #nextEmitAtMs = 0;
    #chunkIntervalMs = 0;
    #warmupUntilMs = 0;
    #started = false;
    #chunkSamples = 0;
    #chunkBytes = 0;

    droppedChunks = 0;
    underflowChunks = 0;
    bytesProduced = 0;
    chunksEmitted = 0;

    constructor(sampleRate, channels, framesPerChunk, onChunk, source = "silence") {
        this.sampleRate = sampleRate;
        this.channels = channels;
        this.framesPerChunk = framesPerChunk;
        this.onChunk = onChunk;
        this.source = source;
    }

    start = () => {
        if (this.#started) return;
        this.#started = true;
        this.#chunkSamples = this.framesPerChunk * this.channels;
        this.#chunkBytes = this.#chunkSamples * Float32Array.BYTES_PER_ELEMENT;
        const chunkIntervalMs = (this.framesPerChunk / this.sampleRate) * 1000;
        this.#chunkIntervalMs = chunkIntervalMs;

        if (this.source && typeof this.source !== "string") {
            if (typeof this.source.on !== "function") {
                throw new TypeError("audioSource must be a file/lavfi string or a Readable stream of Float32 PCM");
            }
            this.#sourceStream = this.source;
            const onData = (chunk) => this.#ingest(chunk);
            const onError = (error) => {
                process.stderr.write(`[AudioFeeder] PCM input stream error: ${error.message}\n`);
                this.#sourceStream = null;
            };
            const onEnd = () => { this.#sourceStream = null; };
            this.#streamListeners = { stream: this.source, onData, onError, onEnd };
            this.source.on("data", onData);
            this.source.on("error", onError);
            this.source.on("end", onEnd);
            this.#warmupUntilMs = Date.now() + DEFAULT_WARMUP_MS;
            this.#scheduleNext(chunkIntervalMs);
            return;
        }

        const inputArgs = this.#resolveInputArgs();
        this.#proc = spawn(process.env.PLOGME_FFMPEG_PATH || "ffmpeg", [
            "-hide_banner", "-loglevel", "error", "-thread_queue_size", "512",
            ...inputArgs,
            "-f", "f32le", "-ac", String(this.channels), "-ar", String(this.sampleRate), "pipe:1",
        ]);
        this.#proc.on("error", (error) => {
            process.stderr.write(`[AudioFeeder] Unable to start FFmpeg: ${error.message}\n`);
            this.#proc = null;
        });
        this.#proc.stdout.on("data", (chunk) => this.#ingest(chunk));
        this.#proc.stderr.on("data", (chunk) => {
            const message = chunk.toString().trim();
            if (message) process.stderr.write(`[AudioFeeder] ${message}\n`);
        });
        this.#proc.on("exit", (code) => {
            if (code !== 0 && code !== null) {
                process.stderr.write(`[AudioFeeder] ffmpeg exited with code=${code}\n`);
            }
            this.#proc = null;
        });
        this.#warmupUntilMs = Date.now() + DEFAULT_WARMUP_MS;
        this.#scheduleNext(chunkIntervalMs);
    };

    /** Queue interleaved Float32 PCM for an already-running call. */
    enqueuePcm = (pcm) => {
        if (!this.#started) this.start();
        if (!(pcm instanceof Float32Array)) {
            if (ArrayBuffer.isView(pcm)) {
                pcm = new Float32Array(
                    pcm.buffer,
                    pcm.byteOffset,
                    Math.floor(pcm.byteLength / Float32Array.BYTES_PER_ELEMENT)
                );
            }
            else if (pcm instanceof ArrayBuffer) {
                pcm = new Float32Array(pcm);
            }
            else {
                throw new TypeError("PCM must be a Float32Array or an ArrayBuffer view.");
            }
        }
        if (pcm.length === 0) return;
        this.#ingest(Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength));
        if (!this.#emitTimer && this.#queue.length > 0) {
            this.#nextEmitAtMs = Date.now();
            this.#scheduleNext(this.#chunkIntervalMs);
        }
    };

    stop = () => {
        if (this.#emitTimer) {
            clearTimeout(this.#emitTimer);
            this.#emitTimer = null;
        }
        this.#proc?.kill("SIGTERM");
        this.#proc = null;
        if (this.#streamListeners) {
            const { stream, onData, onError, onEnd } = this.#streamListeners;
            stream.off?.("data", onData) ?? stream.removeListener?.("data", onData);
            stream.off?.("error", onError) ?? stream.removeListener?.("error", onError);
            stream.off?.("end", onEnd) ?? stream.removeListener?.("end", onEnd);
            stream.pause?.();
        }
        this.#streamListeners = null;
        this.#sourceStream = null;
        this.#pending = Buffer.alloc(0);
        this.#queue = [];
        this.#warmupUntilMs = 0;
    };

    #ingest = (chunk) => {
        const bytes = Buffer.isBuffer(chunk)
            ? chunk
            : chunk instanceof Uint8Array
                ? Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)
                : Buffer.from(chunk);
        this.#pending = Buffer.concat([this.#pending, bytes]);
        while (this.#pending.length >= this.#chunkBytes) {
            if (this.#queue.length >= MAX_QUEUED_CHUNKS) {
                this.#proc?.stdout.pause();
                this.#sourceStream?.pause?.();
                this.droppedChunks += 1;
                break;
            }
            const frame = this.#pending.subarray(0, this.#chunkBytes);
            this.#pending = this.#pending.subarray(this.#chunkBytes);
            const out = new Float32Array(this.#chunkSamples);
            out.set(new Float32Array(frame.buffer, frame.byteOffset, this.#chunkSamples));
            this.bytesProduced += this.#chunkBytes;
            this.#queue.push(out);
        }
    };

    #resolveInputArgs = () => {
        if (!this.source || this.source === "silence") {
            return ["-f", "lavfi", "-i", `aevalsrc=0:d=3600:s=${this.sampleRate}`];
        }
        if (this.source.startsWith("lavfi:")) {
            return ["-f", "lavfi", "-i", this.source.slice("lavfi:".length)];
        }
        return ["-i", this.source];
    };

    #scheduleNext = (chunkIntervalMs) => {
        if (!this.#proc && !this.#sourceStream && this.#queue.length === 0) return;
        const now = Date.now();
        if (this.#nextEmitAtMs === 0) this.#nextEmitAtMs = now;
        const delayMs = Math.max(0, this.#nextEmitAtMs - now);
        this.#emitTimer = setTimeout(() => {
            this.#emitTimer = null;
            if (this.#queue.length < LOW_WATERMARK_CHUNKS && Date.now() < this.#warmupUntilMs) {
                this.#nextEmitAtMs = Date.now() + 10;
                this.#scheduleNext(chunkIntervalMs);
                return;
            }
            this.#flushOne();
            this.#nextEmitAtMs += chunkIntervalMs;
            this.#scheduleNext(chunkIntervalMs);
        }, delayMs);
    };

    #flushOne = () => {
        let nextChunk = this.#queue.shift();
        if (!nextChunk) {
            nextChunk = new Float32Array(this.#chunkSamples);
            this.underflowChunks += 1;
        }
        this.chunksEmitted += 1;
        this.onChunk(nextChunk);
        if (this.#queue.length <= MAX_QUEUED_CHUNKS / 4) {
            if (this.#proc?.stdout.isPaused()) this.#proc.stdout.resume();
            this.#sourceStream?.resume?.();
        }
    };
}
