import type { MediaHttpOptions, MediaProgress } from './messages-media'

export interface UrlInfoOptions {
    thumbnailWidth?: number
    fetchOpts?: MediaHttpOptions & { timeout?: number }
    agent?: unknown
    fetchAgent?: unknown
    signal?: AbortSignal
    uploadImage?: (filePath: string, opts: any) => Promise<any>
    logger?: any
}

export declare function getUrlInfo(text: string, opts?: UrlInfoOptions): Promise<any>
export declare function assertPublicHttpUrl(url: string): Promise<string>
export type { MediaProgress }
