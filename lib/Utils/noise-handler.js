"use strict"

Object.defineProperty(exports, "__esModule", { value: true })

const boom_1 = require("@hapi/boom")
const WAProto_1 = require("../../WAProto")
const Defaults_1 = require("../Defaults")
const WABinary_1 = require("../WABinary")
const crypto_1 = require("./crypto")
const { nativeX25519SharedKey, toX25519PrivateKey, toX25519PublicKey } = require("./x25519-native")

const generateIV = (counter) => {
    const iv = new ArrayBuffer(12)
    new DataView(iv).setUint32(8, counter)
    return new Uint8Array(iv)
}

const invalidCertificate = (message) => new boom_1.Boom(message, { statusCode: 400 })

const parseNoiseCertificate = (cert, name) => {
    if (!cert?.details?.length || !cert?.signature?.length) {
        throw invalidCertificate(`invalid noise ${name} certificate`)
    }
    let details
    try {
        details = WAProto_1.proto.CertChain.NoiseCertificate.Details.decode(cert.details)
    } catch {
        throw invalidCertificate(`invalid noise ${name} certificate details`)
    }
    const { serial, issuerSerial, key } = details
    if (serial === null || serial === undefined) {
        throw invalidCertificate(`noise ${name} certificate is missing its serial`)
    }
    if (issuerSerial === null || issuerSerial === undefined) {
        throw invalidCertificate(`noise ${name} certificate is missing its issuer serial`)
    }
    if (!key?.length) {
        throw invalidCertificate(`noise ${name} certificate is missing its key`)
    }
    return { serial, issuerSerial, key, details: cert.details, signature: cert.signature }
}

// Verifies the certificate chain the server sends in its Noise hello, the same way WhatsApp Web does
// (WAVerifyChainCertificateWA6): - the intermediate is issued (issuer serial) and signed by the pinned WhatsApp root, - the leaf is issued…
const verifyNoiseCertificateChain = (certChain, serverStaticKey, root = { publicKey: Defaults_1.WA_CERT_DETAILS.PUBLIC_KEY, serial: Defaults_1.WA_CERT_DETAILS.SERIAL }) => {
    let decoded
    try {
        decoded = WAProto_1.proto.CertChain.decode(certChain)
    } catch {
        throw invalidCertificate('invalid noise certificate chain')
    }
    const intermediate = parseNoiseCertificate(decoded.intermediate, 'intermediate')
    if (intermediate.issuerSerial !== (root.serial ?? 0)) {
        throw invalidCertificate('noise intermediate certificate was not issued by the root')
    }
    if (!crypto_1.Curve.verify(Buffer.from(root.publicKey), intermediate.details, intermediate.signature)) {
        throw invalidCertificate('noise intermediate certificate signature invalid')
    }
    const leaf = parseNoiseCertificate(decoded.leaf, 'leaf')
    if (leaf.issuerSerial !== intermediate.serial) {
        throw invalidCertificate('noise leaf certificate was not issued by the intermediate')
    }
    if (!crypto_1.Curve.verify(intermediate.key, leaf.details, leaf.signature)) {
        throw invalidCertificate('noise certificate signature invalid')
    }
    if (!Buffer.from(leaf.key).equals(Buffer.from(serverStaticKey))) {
        throw invalidCertificate('noise leaf certificate key does not match the server static key')
    }
}

const makeNoiseHandler = ({ keyPair: { private: privateKey, public: publicKey }, NOISE_HEADER, logger, routingInfo, certificateRoot }) => {
    logger = logger.child({ class: 'ns' })
    const authenticate = (data) => {
        if (!isFinished) {
            hash = crypto_1.sha256(Buffer.concat([hash, data]))
        }
    }
    const encrypt = (plaintext) => {
        const result = crypto_1.aesEncryptGCM(plaintext, encKey, generateIV(writeCounter), hash)
        writeCounter += 1
        authenticate(result)
        return result
    }
    const decrypt = (ciphertext) => {
        // before the handshake is finished, we use the same counter
        // after handshake, the counters are different
        const iv = generateIV(isFinished ? readCounter : writeCounter)
        const result = crypto_1.aesDecryptGCM(ciphertext, decKey, iv, hash)
        if (isFinished) {
            readCounter += 1
        }
        else {
            writeCounter += 1
        }
        authenticate(ciphertext)
        return result
    }
    const localHKDF = async (data) => {
        const key = await crypto_1.hkdf(Buffer.from(data), 64, { salt, info: '' })
        return [key.slice(0, 32), key.slice(32)]
    }
    const mixIntoKey = async (data) => {
        const [write, read] = await localHKDF(data)
        salt = write
        encKey = read
        decKey = read
        readCounter = 0
        writeCounter = 0
    }
    const finishInit = async () => {
        const [write, read] = await localHKDF(new Uint8Array(0))
        encKey = write
        decKey = read
        hash = Buffer.from([])
        readCounter = 0
        writeCounter = 0
        isFinished = true
    }
    const data = Buffer.from(Defaults_1.NOISE_MODE)
    let hash = data.byteLength === 32 ? data : crypto_1.sha256(data)
    let salt = hash
    let encKey = hash
    let decKey = hash
    let readCounter = 0
    let writeCounter = 0
    let isFinished = false
    let sentIntro = false
    let inBytes = Buffer.alloc(0)
    // CONNECTION STABILITY: Maximum size for the inBytes accumulation buffer.
    const MAX_BUFFER_SIZE = 10 * 1024 * 1024 // 10MB
    // the frame length prefix is 3 bytes; a longer frame cannot be encoded
    const MAX_FRAME_SIZE = 0xffffff
    let isDestroyed = false
    let decodeChain = Promise.resolve()
    let queuedBytes = 0 // F9: bytes waiting in decodeChain, not yet in inBytes
    // Fail closed: once framing/decryption desyncs, the byte stream can never be resynchronised (counters/hash no longer
    // match the peer), so wipe key material and refuse further use instead of parsing subsequent bytes as fresh frames.
    const destroyState = () => {
        isDestroyed = true
        inBytes = Buffer.alloc(0)
        for (const buf of [hash, salt, encKey, decKey]) {
            try { buf?.fill?.(0) } catch { }
        }
        readCounter = 0
        writeCounter = 0
    }
    authenticate(NOISE_HEADER)
    authenticate(publicKey)
    return {
        get isFinished() {
            return isFinished
        },
        encrypt,
        decrypt,
        authenticate,
        mixIntoKey,
        finishInit,
        processHandshake: async ({ serverHello }, noiseKey) => {
            authenticate(serverHello.ephemeral)
            // #3588: reuse the client ephemeral private key (ee, es) and the
            // server ephemeral public key (ee, se) across the three steps;
            // undefined off Bun, where Curve.sharedKey stays in charge
            const ephemeralPrivKey = toX25519PrivateKey(privateKey)
            const serverEphemeralPubKey = ephemeralPrivKey ? toX25519PublicKey(serverHello.ephemeral) : undefined
            await mixIntoKey(nativeX25519SharedKey(ephemeralPrivKey, serverEphemeralPubKey)
                ?? crypto_1.Curve.sharedKey(privateKey, serverHello.ephemeral))
            const decStaticContent = decrypt(serverHello.static)
            const serverStaticPubKey = ephemeralPrivKey ? toX25519PublicKey(decStaticContent) : undefined
            await mixIntoKey(nativeX25519SharedKey(ephemeralPrivKey, serverStaticPubKey)
                ?? crypto_1.Curve.sharedKey(privateKey, decStaticContent))
            const certDecoded = decrypt(serverHello.payload)
            verifyNoiseCertificateChain(certDecoded, decStaticContent, certificateRoot)
            const keyEnc = encrypt(noiseKey.public)
            const noisePrivKey = serverEphemeralPubKey ? toX25519PrivateKey(noiseKey.private) : undefined
            await mixIntoKey(nativeX25519SharedKey(noisePrivKey, serverEphemeralPubKey)
                ?? crypto_1.Curve.sharedKey(noiseKey.private, serverHello.ephemeral))
            return keyEnc
        },
        encodeFrame: (data) => {
            if (isDestroyed) {
                throw new boom_1.Boom('noise handler is destroyed', { statusCode: 400 })
            }
            // Length-check BEFORE encrypting: encrypting first advanced the write counter/hash and only then threw on oversize,
            // desyncing every later frame. AES-GCM adds a 16-byte tag once finished.
            const wireLength = data.byteLength + (isFinished ? 16 : 0)
            if (wireLength > MAX_FRAME_SIZE) {
                throw new boom_1.Boom(`frame of ${wireLength} bytes exceeds the ${MAX_FRAME_SIZE} byte noise frame limit`, { statusCode: 400 })
            }
            if (isFinished) {
                data = encrypt(data)
            }
            let header
            if (routingInfo) {
                header = Buffer.alloc(7)
                header.write('ED', 0, 'utf8')
                header.writeUint8(0, 2)
                header.writeUint8(1, 3)
                header.writeUint8(routingInfo.byteLength >> 16, 4)
                header.writeUint16BE(routingInfo.byteLength & 65535, 5)
                header = Buffer.concat([header, routingInfo, NOISE_HEADER])
            }
            else {
                header = Buffer.from(NOISE_HEADER)
            }
            const introSize = sentIntro ? 0 : header.length
            const frame = Buffer.alloc(introSize + 3 + data.byteLength)
            if (!sentIntro) {
                frame.set(header)
                sentIntro = true
            }
            frame.writeUInt8(data.byteLength >> 16, introSize)
            frame.writeUInt16BE(65535 & data.byteLength, introSize + 1)
            frame.set(data, introSize + 3)
            return frame
        },
        decodeFrame: (newData, onFrame) => {
            // Serialize concurrent calls: two interleaved decodes raced on inBytes and could split/merge frames arbitrarily.
            queuedBytes += newData.length
            if (queuedBytes > MAX_BUFFER_SIZE) {
                queuedBytes -= newData.length
                destroyState()
                return Promise.reject(new boom_1.Boom('noise handler decode queue exceeded max size', { statusCode: 400 }))
            }
            const run = decodeChain.catch(() => undefined).then(async () => {
                queuedBytes -= newData.length
                if (isDestroyed) return
                const getBytesSize = () => {
                    if (inBytes.length >= 3) {
                        return (inBytes.readUInt8() << 16) | inBytes.readUInt16BE(1)
                    }
                }
                inBytes = Buffer.concat([inBytes, newData])
                logger.trace(`recv ${newData.length} bytes, total recv ${inBytes.length} bytes`)
                if (inBytes.length > MAX_BUFFER_SIZE) {
                    // Never just clear and keep parsing: the remaining bytes
                    // would be read as fresh frames against stale counters.
                    destroyState()
                    throw new boom_1.Boom('noise handler buffer exceeded max size', { statusCode: 400 })
                }
                let size = getBytesSize()
                while (size !== undefined && inBytes.length >= size + 3) {
                    if (size === 0) {
                        // a zero-length frame was never consumed, stalling
                        // every later frame; it is not a valid stanza either
                        destroyState()
                        throw new boom_1.Boom('received zero-length noise frame', { statusCode: 400 })
                    }
                    let frame = inBytes.slice(3, size + 3)
                    inBytes = inBytes.slice(size + 3)
                    if (isFinished) {
                        try {
                            const result = decrypt(frame)
                            frame = await WABinary_1.decodeBinaryNode(result)
                        } catch (err) {
                            // frame already consumed and counters may have
                            // advanced: the stream cannot be resynchronised
                            destroyState()
                            throw err
                        }
                    }
                    logger.trace({ msg: frame?.attrs?.id }, 'recv frame')
                    try {
                        onFrame(frame)
                    } catch (err) {
                        // a throwing listener must not strand the frames
                        // still buffered behind this one
                        logger.error({ err }, 'error in noise frame handler')
                    }
                    if (isDestroyed) return
                    size = getBytesSize()
                }
            })
            decodeChain = run.catch(() => undefined)
            return run
        },
        // Release all internal state, wiping key material, so the noise handler doesn't hold secrets after disconnect.
        destroy: () => {
            destroyState()
        }
    }
}

module.exports = {
  makeNoiseHandler,
  verifyNoiseCertificateChain
}