import type { Readable } from 'stream'

export interface MediaProgress {
    bytesReceived?: number
    bytesSent?: number
    totalBytes?: number
}

export interface MediaHttpOptions {
    agent?: unknown
    fetchAgent?: unknown
    httpsAgent?: unknown
    httpAgent?: unknown
    headers?: Record<string, string>
    /** socket idle timeout in ms; 0 disables */
    timeout?: number
    /** byte cap; 0 or Infinity disables */
    maxContentLength?: number
    signal?: AbortSignal
    onProgress?: (progress: MediaProgress) => void
    [key: string]: unknown
}

export interface DownloadMediaOptions {
    startByte?: number
    /** exclusive */
    endByte?: number
    host?: string
    options?: MediaHttpOptions
    maxContentLength?: number
    signal?: AbortSignal
    onProgress?: (progress: MediaProgress) => void
    /** verify plaintext against message fileSha256 on full downloads (default true) */
    verifyFileSha256?: boolean
    /** download media without a mediaKey as-is (channel media); false requires a mediaKey. downloadMediaMessage sets it for channels. */
    allowUnencrypted?: boolean
    /** called on 410/404 to request a re-upload; returns the updated message */
    reuploadRequest?: (message: any) => Promise<any>
    updateMediaMessage?: (message: any) => Promise<any>
    [key: string]: unknown
}

export type MediaInput = Buffer | Uint8Array | { stream: Readable } | { url: string | URL }

export declare const DEFAULT_DOWNLOAD_MAX_BYTES: number
export declare const MEDIA_RETRY_STATUS_MAP: Record<number, number>

export declare function normalizeMediaType(type: string): string
export declare function hkdfInfoKey(type: string): string
export declare function getMediaKeys(buffer: Buffer | string, mediaType: string): Promise<{ iv: Buffer; cipherKey: Buffer; macKey: Buffer }>
export declare function extractVideoThumb(videoPath: string, time?: string, size?: { width: number }, options?: { timeoutMs?: number; maxOutputBytes?: number; signal?: AbortSignal }): Promise<Buffer>
export declare function toOpusAudio(buffer: Buffer, options?: { bitrate?: string; timeoutMs?: number; maxOutputBytes?: number; signal?: AbortSignal }): Promise<Buffer>
export declare function extractImageThumb(input: Buffer | string | Readable, widthOrHdMode?: number | boolean, options?: MediaHttpOptions): Promise<{ buffer: Buffer; original: { width?: number; height?: number } }>
export declare function isAnimatedWebp(buffer: Buffer): boolean
export declare function isAnimatedWebpFile(filePath: string): Promise<boolean>
export declare function getVideoMetadata(filePath: string): Promise<{ seconds?: number; width?: number; height?: number } | undefined>
export declare function encodeBase64EncodedStringForUpload(b64: string): string
export declare function generateProfilePicture(mediaUpload: Buffer | string | URL | { url: string | URL } | { stream: Readable }, options?: MediaHttpOptions): Promise<{ img: Buffer }>
export declare function mediaMessageSHA256B64(message: Record<string, any>): string | undefined
export declare function getAudioDuration(buffer: Buffer | string | Readable): Promise<number | undefined>
export declare function getAudioWaveform(buffer: Buffer | string | Readable, logger?: any): Promise<Uint8Array | undefined>
export declare function toReadable(buffer: Buffer | Uint8Array): Readable
export declare function toBuffer(stream: Readable, maxBytes?: number): Promise<Buffer>
export declare function getStream(item: MediaInput, opts?: MediaHttpOptions): Promise<{ stream: Readable; type: 'buffer' | 'readable' | 'remote' | 'file' }>
export declare function generateThumbnail(file: string, mediaType: string, options?: any): Promise<{ thumbnail?: string; originalImageDimensions?: { width: number; height: number } }>
export declare function getHttpStream(url: string | URL, options?: MediaHttpOptions & { isAllowedRedirect?: (url: URL) => boolean | Promise<boolean> }): Promise<Readable>
export declare function prepareStream(media: MediaInput, mediaType: string, opts?: { logger?: any; saveOriginalFileIfRequired?: boolean; opts?: MediaHttpOptions }): Promise<any>
export declare function encryptedStream(media: MediaInput, mediaType: string, opts?: { logger?: any; saveOriginalFileIfRequired?: boolean; opts?: MediaHttpOptions }): Promise<any>
export declare function getUrlFromDirectPath(directPath: string, host?: string): string
export declare function isWhatsAppMediaHost(host: string): boolean
export declare function getFileType(data: Buffer | Uint8Array): { mime: string; ext: string }
export declare function getFile(input: any, saveToFile?: boolean, options?: { signal?: AbortSignal; timeoutMs?: number; maxContentLength?: number; maxBytes?: number }): Promise<{ res?: Response; filename?: string; mime: string; ext: string; data: Buffer; deleteFile: () => Promise<void> }>
export declare function downloadContentFromMessage(media: any, type: string, opts?: DownloadMediaOptions): Promise<Readable>
export declare function downloadEncryptedContent(downloadUrl: string, keys: { cipherKey: Buffer; iv: Buffer; macKey?: Buffer }, opts?: DownloadMediaOptions): Promise<Readable>
export declare function downloadPlainContent(downloadUrl: string, opts?: DownloadMediaOptions): Promise<Readable>
export declare function extensionForMediaMessage(message: Record<string, any>): string | undefined
export declare function getRawMediaUploadData(media: MediaInput, mediaType: string, logger?: any, opts?: MediaHttpOptions): Promise<{ filePath: string; fileSha256: Buffer; fileLength: number }>
export declare function getWAUploadToServer(config: any, refreshMediaConn: (force?: boolean) => Promise<any>): (filePath: string, opts: { mediaType: string; fileEncSha256B64: string; newsletter?: boolean; timeoutMs?: number; signal?: AbortSignal; onProgress?: (progress: MediaProgress) => void }) => Promise<any>
export declare function getMediaRetryKey(mediaKey: Buffer | string): Promise<Buffer>
export declare function encryptMediaRetryRequest(key: any, mediaKey: Buffer, meId: string): Promise<any>
export declare function decodeMediaRetryNode(node: any): { key: any; media?: { ciphertext: Buffer; iv: Buffer }; error?: Error }
export declare function decryptMediaRetryData(data: { ciphertext: Buffer; iv: Buffer }, mediaKey: Buffer, msgId: string): Promise<any>
export declare function getStatusCodeForMediaRetry(code: number): number
