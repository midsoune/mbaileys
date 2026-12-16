"use strict"

Object.defineProperty(exports, "__esModule", { value: true })

const WAProto_1 = require("../../../WAProto")
const ciphertext_message_1 = require("./ciphertext-message")

class SenderKeyDistributionMessage extends ciphertext_message_1.CiphertextMessage {
    constructor(id, iteration, chainKey, signatureKey, serialized) {
        super()
        if (serialized) {
            const bytes = Buffer.isBuffer(serialized) ? serialized : Buffer.from(serialized)
            if (bytes.length < 2) {
                throw new Error('Invalid sender key distribution message: too short')
            }
            if ((bytes[0] >> 4) !== this.CURRENT_VERSION) {
                throw new Error(`Invalid sender key distribution message: unsupported version ${bytes[0] >> 4}`)
            }
            try {
                const message = bytes.slice(1)
                const distributionMessage = WAProto_1.proto.SenderKeyDistributionMessage.decode(message).toJSON()
                if (!Number.isInteger(distributionMessage.id) || distributionMessage.id < 0 ||
                    !Number.isInteger(distributionMessage.iteration) || distributionMessage.iteration < 0 ||
                    !distributionMessage.chainKey?.length || !distributionMessage.signingKey?.length) {
                    throw new Error('Invalid sender key distribution message: missing id/iteration/chainKey/signingKey')
                }
                this.serialized = bytes
                this.id = distributionMessage.id
                this.iteration = distributionMessage.iteration
                this.chainKey =
                    typeof distributionMessage.chainKey === 'string'
                        ? Buffer.from(distributionMessage.chainKey, 'base64')
                        : distributionMessage.chainKey
                this.signatureKey =
                    typeof distributionMessage.signingKey === 'string'
                        ? Buffer.from(distributionMessage.signingKey, 'base64')
                        : distributionMessage.signingKey
            }
            catch (e) {
                if (e.message?.startsWith('Invalid sender key distribution')) {
                    throw e
                }
                throw new Error('Invalid sender key distribution message: decode failed', { cause: e })
            }
        }
        else {
            const version = this.intsToByteHighAndLow(this.CURRENT_VERSION, this.CURRENT_VERSION)
            this.id = id
            this.iteration = iteration
            this.chainKey = chainKey
            this.signatureKey = signatureKey
            const message = WAProto_1.proto.SenderKeyDistributionMessage.encode(WAProto_1.proto.SenderKeyDistributionMessage.create({
                id,
                iteration,
                chainKey,
                signingKey: this.signatureKey
            })).finish()
            this.serialized = Buffer.concat([Buffer.from([version]), message])
        }
    }
    intsToByteHighAndLow(highValue, lowValue) {
        return (((highValue << 4) | lowValue) & 0xff) % 256
    }
    serialize() {
        return this.serialized
    }
    getType() {
        return this.SENDERKEY_DISTRIBUTION_TYPE
    }
    getIteration() {
        return this.iteration
    }
    getChainKey() {
        return typeof this.chainKey === 'string' ? Buffer.from(this.chainKey, 'base64') : this.chainKey
    }
    getSignatureKey() {
        return typeof this.signatureKey === 'string' ? Buffer.from(this.signatureKey, 'base64') : this.signatureKey
    }
    getId() {
        return this.id
    }
}

module.exports = {
  SenderKeyDistributionMessage
}