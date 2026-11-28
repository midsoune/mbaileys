const toBytes = (value) => {
    if (value instanceof Uint8Array)
        return value;
    if (Buffer.isBuffer(value))
        return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    if (value instanceof ArrayBuffer)
        return new Uint8Array(value);
    if (ArrayBuffer.isView(value))
        return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    throw new TypeError("Video frame data must be a Uint8Array, Buffer, ArrayBuffer, or typed-array view.");
};

/** Feeds raw NV12 frames supplied by an async iterable into the WASM video driver. */
export class VideoFeeder {
    #source;
    #sendFrame;
    #onError;
    #running = false;
    #iterator = null;

    constructor(source, sendFrame, onError = () => {}) {
        if (!source || typeof source[Symbol.asyncIterator] !== "function") {
            throw new TypeError("videoSource must be an async iterable of raw NV12 frame objects.");
        }
        if (typeof sendFrame !== "function")
            throw new TypeError("sendFrame must be a function.");
        this.#source = source;
        this.#sendFrame = sendFrame;
        this.#onError = onError;
    }

    start() {
        if (this.#running)
            return;
        this.#running = true;
        void this.#consume();
    }

    stop() {
        this.#running = false;
        try {
            void this.#iterator?.return?.();
        }
        catch { }
        this.#iterator = null;
    }

    async #consume() {
        try {
            this.#iterator = this.#source[Symbol.asyncIterator]();
            while (this.#running) {
                const { value, done } = await this.#iterator.next();
                if (done || !this.#running)
                    break;
                this.#sendFrame(VideoFeeder.validateFrame(value));
            }
        }
        catch (error) {
            if (this.#running)
                this.#onError(error instanceof Error ? error : new Error(String(error)));
        }
        finally {
            this.#running = false;
            this.#iterator = null;
        }
    }

    static validateFrame(frame) {
        if (!frame || typeof frame !== "object")
            throw new TypeError("Each video frame must be an object.");
        const width = Math.trunc(Number(frame.width));
        const height = Math.trunc(Number(frame.height));
        if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 2 || height < 2 || width % 2 || height % 2) {
            throw new RangeError("NV12 frame width and height must be positive even integers.");
        }
        const data = toBytes(frame.data);
        const expectedBytes = width * height * 3 / 2;
        if (!Number.isSafeInteger(expectedBytes) || data.byteLength !== expectedBytes) {
            throw new RangeError(`NV12 frame has ${data.byteLength} bytes; ${expectedBytes} required for ${width}x${height}.`);
        }
        const fps = Number(frame.fps ?? 30);
        if (!Number.isFinite(fps) || fps < 1 || fps > 60)
            throw new RangeError("Video frame fps must be between 1 and 60.");
        return {
            data,
            width,
            height,
            fps: Math.round(fps),
            format: Number.isInteger(frame.format) ? frame.format : 0,
            orientation: Number.isInteger(frame.orientation) ? frame.orientation : 0,
            timestamp: Number.isFinite(Number(frame.timestamp)) ? Math.trunc(Number(frame.timestamp)) : Date.now() * 1000,
        };
    }
}
