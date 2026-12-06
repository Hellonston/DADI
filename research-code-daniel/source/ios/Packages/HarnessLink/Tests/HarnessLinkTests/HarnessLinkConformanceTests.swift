import CryptoKit
import Foundation
import Testing
@testable import HarnessLink

struct HarnessLinkConformanceTests {
    @Test
    func canonicalJSONMatchesEveryVector() throws {
        let vector = try fixture("canonical")
        for item in vector["cases"] as! [[String: Any]] {
            let actual = try CanonicalJSON.data(item["input"]!)
            let expected = (item["output"] as! [String: Any])["utf8"] as! String
            #expect(String(decoding: actual, as: UTF8.self) == expected)
        }
    }

    @Test
    func pairingOfferDecodesCanonicalCodeAndDeepLinks() throws {
        let vector = try fixture("pairing")
        let now = (vector["now"] as! NSNumber).int64Value
        let code = vector["code"] as! String
        let offer = try PairingOffer.decode(code, now: now)
        let expected = vector["decoded"] as! [String: Any]
        #expect(offer.hostId == expected["hostId"] as? String)
        #expect(offer.hostPublicKey == expected["hostPublicKey"] as? String)
        #expect(try offer.code == code)
        #expect(try PairingOffer.decode(vector["uri"] as! String, now: now) == offer)
        #expect(try PairingOffer.decode(vector["fragmentUri"] as! String, now: now) == offer)
    }

    @Test
    func handshakeMatchesEveryDerivedByte() throws {
        let vector = try fixture("handshake")
        let input = vector["inputs"] as! [String: Any]
        let keys = try LinkHandshake.deriveDeviceKeys(
            deviceStaticPrivateKey: bytes(input, "deviceStaticPrivateKey"),
            hostStaticPublicKey: bytes(input, "hostStaticPublicKey"),
            deviceEphemeralPrivateKey: bytes(input, "deviceEphemeralPrivateKey"),
            hostEphemeralPublicKey: bytes(input, "hostEphemeralPublicKey"),
            hello: input["hello"] as! [String: Any],
            helloAck: input["helloAck"] as! [String: Any]
        )
        let expected = vector["derived"] as! [String: Any]
        #expect(Base64URL.encode(keys.dh1) == encoded(expected, "dh1"))
        #expect(Base64URL.encode(keys.dh2) == encoded(expected, "dh2"))
        #expect(Base64URL.encode(keys.dh3) == encoded(expected, "dh3"))
        #expect(Base64URL.encode(keys.ikm) == encoded(expected, "ikm"))
        #expect(Base64URL.encode(keys.transcript) == encoded(expected, "transcript"))
        #expect(Base64URL.encode(keys.salt) == encoded(expected, "salt"))
        #expect(Base64URL.encode(keys.okm) == encoded(expected, "okm"))
        #expect(Base64URL.encode(keys.deviceToHostKey) == encoded(expected, "d2hKey"))
        #expect(Base64URL.encode(keys.hostToDeviceKey) == encoded(expected, "h2dKey"))
        #expect(Base64URL.encode(keys.sessionId) == encoded(expected, "sessionId"))

        let hostKeys = try LinkHandshake.deriveHostKeys(
            hostStaticPrivateKey: bytes(input, "hostStaticPrivateKey"),
            deviceStaticPublicKey: bytes(input, "deviceStaticPublicKey"),
            hostEphemeralPrivateKey: bytes(input, "hostEphemeralPrivateKey"),
            deviceEphemeralPublicKey: bytes(input, "deviceEphemeralPublicKey"),
            hello: input["hello"] as! [String: Any],
            helloAck: input["helloAck"] as! [String: Any]
        )
        #expect(hostKeys.okm == keys.okm)
    }

    @Test
    func framesMatchBothDirectionsAndCounters() throws {
        let keys = try handshakeKeys()
        let vector = try fixture("frames")
        let frames = vector["frames"] as! [String: Any]
        for (direction, key) in [("d2h", keys.deviceToHostKey), ("h2d", keys.hostToDeviceKey)] {
            var sealer = try LinkFrameCipher(key: key, sessionId: keys.sessionId)
            var opener = try LinkFrameCipher(key: key, sessionId: keys.sessionId)
            for item in frames[direction] as! [[String: Any]] {
                let plaintext = ((item["plaintext"] as! [String: Any])["utf8"] as! String).data(using: .utf8)!
                let frame = try sealer.seal(plaintext)
                #expect(Base64URL.encode(frame) == ((item["frame"] as! [String: Any])["b64u"] as! String))
                #expect(try opener.open(frame) == plaintext)
            }
        }
    }

    @Test
    func uploadCipherMatchesReferenceVectors() throws {
        let vector = try fixture("uploads")
        let input = vector["inputs"] as! [String: Any]
        let cipher = try LinkTransferCipher(
            devicePrivateKey: Base64URL.decode(input["devicePrivateKey"] as! String),
            hostPublicKey: Base64URL.decode(input["hostPublicKey"] as! String),
            hostId: input["hostId"] as! String,
            deviceId: input["deviceId"] as! String
        )
        let uploadId = input["uploadId"] as! String
        let offset = (input["offset"] as! NSNumber).int64Value
        let request = try CanonicalJSON.data(input["request"]!)
        let response = try CanonicalJSON.data(input["response"]!)
        let encrypted = vector["encrypted"] as! [String: Any]
        let requestNonce = try Base64URL.decode(input["requestNonce"] as! String)
        let responseNonce = try Base64URL.decode(input["responseNonce"] as! String)

        let sealedRequest = try cipher.seal(request, uploadId: uploadId, offset: offset, direction: .deviceToHost, nonce: requestNonce)
        #expect(Base64URL.encode(sealedRequest) == encrypted["request"] as? String)
        #expect(try cipher.open(sealedRequest, uploadId: uploadId, offset: offset, direction: .deviceToHost) == request)

        let sealedResponse = try cipher.seal(response, uploadId: uploadId, offset: offset, direction: .hostToDevice, nonce: responseNonce)
        #expect(Base64URL.encode(sealedResponse) == encrypted["response"] as? String)
        #expect(try cipher.open(sealedResponse, uploadId: uploadId, offset: offset, direction: .hostToDevice) == response)
        #expect(throws: LinkCryptoError.authenticationFailed) {
            try cipher.open(sealedRequest, uploadId: uploadId, offset: offset + 1, direction: .deviceToHost)
        }
    }

    @Test
    func negativeVectorsRejectWrongKeysTamperingReplayAndExpiredCodes() throws {
        let negative = try fixture("negative")
        let handshake = try fixture("handshake")
        let input = handshake["inputs"] as! [String: Any]
        let vectors = negative["wrongDeviceStaticKey"] as! [String: Any]
        let wrongDeviceKeys = try LinkHandshake.deriveDeviceKeys(
            deviceStaticPrivateKey: bytes(vectors, "privateKey"),
            hostStaticPublicKey: bytes(input, "hostStaticPublicKey"),
            deviceEphemeralPrivateKey: bytes(input, "deviceEphemeralPrivateKey"),
            hostEphemeralPublicKey: bytes(input, "hostEphemeralPublicKey"),
            hello: input["hello"] as! [String: Any],
            helloAck: input["helloAck"] as! [String: Any]
        )
        let validKeys = try handshakeKeys()
        let h2d = (((try fixture("frames"))["frames"] as! [String: Any])["h2d"] as! [[String: Any]])[0]
        let frame = try Base64URL.decode((h2d["frame"] as! [String: Any])["b64u"] as! String)
        var wrongDeviceReceiver = try LinkFrameCipher(
            sendKey: wrongDeviceKeys.hostToDeviceKey,
            receiveKey: wrongDeviceKeys.hostToDeviceKey,
            sessionId: wrongDeviceKeys.sessionId
        )
        #expect(throws: LinkCryptoError.authenticationFailed) { try wrongDeviceReceiver.open(frame) }

        let wrongHost = negative["wrongHostStaticKey"] as! [String: Any]
        let wrongHostKeys = try LinkHandshake.deriveHostKeys(
            hostStaticPrivateKey: bytes(wrongHost, "privateKey"),
            deviceStaticPublicKey: bytes(input, "deviceStaticPublicKey"),
            hostEphemeralPrivateKey: bytes(input, "hostEphemeralPrivateKey"),
            deviceEphemeralPublicKey: bytes(input, "deviceEphemeralPublicKey"),
            hello: input["hello"] as! [String: Any],
            helloAck: input["helloAck"] as! [String: Any]
        )
        let wrongSessionId = try bytes(wrongHost, "derivedSessionId")
        #expect(wrongHostKeys.sessionId == wrongSessionId)
        var wrongHostReceiver = try LinkFrameCipher(
            sendKey: wrongHostKeys.deviceToHostKey,
            receiveKey: wrongHostKeys.deviceToHostKey,
            sessionId: wrongHostKeys.sessionId
        )
        let d2h = (((try fixture("frames"))["frames"] as! [String: Any])["d2h"] as! [[String: Any]])[0]
        let d2hFrame = try Base64URL.decode((d2h["frame"] as! [String: Any])["b64u"] as! String)
        #expect(throws: LinkCryptoError.authenticationFailed) { try wrongHostReceiver.open(d2hFrame) }

        let tampered = negative["tamperedCiphertext"] as! [String: Any]
        var tamperReceiver = try LinkFrameCipher(key: validKeys.hostToDeviceKey, sessionId: validKeys.sessionId)
        let tamperedFrame = try Base64URL.decode((tampered["tamperedFrame"] as! [String: Any])["b64u"] as! String)
        #expect(throws: LinkCryptoError.authenticationFailed) { try tamperReceiver.open(tamperedFrame) }

        var replayReceiver = try LinkFrameCipher(key: validKeys.hostToDeviceKey, sessionId: validKeys.sessionId)
        _ = try replayReceiver.open(frame)
        #expect(throws: LinkCryptoError.counterMismatch(expected: Data(repeating: 0, count: 11) + Data([1]), received: Data(repeating: 0, count: 12))) {
            try replayReceiver.open(frame)
        }

        let expired = negative["expiredPairing"] as! [String: Any]
        let expiredCode = expired["code"] as! String
        let now = (expired["now"] as! NSNumber).int64Value
        #expect(throws: PairingOfferError.expired) { try PairingOffer.decode(expiredCode, now: now) }
    }

    @Test
    func ulidUsesCanonicalCrockfordEncoding() throws {
        let id = try ULID.generate(now: Date(timeIntervalSince1970: 1_800_000_000), randomBytes: { _ in Data(repeating: 0, count: 10) })
        #expect(id == "01MCC5RM000000000000000000")
        #expect(ULID.isCanonical(id))
        #expect(!ULID.isCanonical("I" + id.dropFirst()))
    }

    @Test
    func mutationEncodingKeepsPreparationAndWorkspaceReceipts() throws {
        let id = "00000000000000000000000031"
        let receipt = "00000000000000000000000032"
        for method in ["generation.prepare", "generation.start", "workspace.mutate", "session.permissions.set"] {
            let data = try LinkRequestEncoder.encode(id: id, method: method, params: Data("{}".utf8), idem: receipt)
            let object = try #require(JSONSerialization.jsonObject(with: data) as? [String: Any])
            #expect(object["method"] as? String == method)
            #expect(object["idem"] as? String == receipt)
        }
        #expect(throws: LinkPeerError.self) {
            try LinkRequestEncoder.encode(id: id, method: "generation.catalog", params: Data("{}".utf8), idem: receipt)
        }
        #expect(throws: LinkPeerError.self) {
            try LinkRequestEncoder.encode(id: id, method: "generation.prepare", params: Data("{}".utf8), idem: "wrong")
        }
    }

    private func handshakeKeys() throws -> HandshakeKeys {
        let vector = try fixture("handshake")
        let input = vector["inputs"] as! [String: Any]
        return try LinkHandshake.deriveDeviceKeys(
            deviceStaticPrivateKey: bytes(input, "deviceStaticPrivateKey"),
            hostStaticPublicKey: bytes(input, "hostStaticPublicKey"),
            deviceEphemeralPrivateKey: bytes(input, "deviceEphemeralPrivateKey"),
            hostEphemeralPublicKey: bytes(input, "hostEphemeralPublicKey"),
            hello: input["hello"] as! [String: Any],
            helloAck: input["helloAck"] as! [String: Any]
        )
    }

    private func fixture(_ name: String) throws -> [String: Any] {
        let url = Bundle.module.url(forResource: name, withExtension: "json", subdirectory: "Vectors")!
        return try JSONSerialization.jsonObject(with: Data(contentsOf: url)) as! [String: Any]
    }

    private func bytes(_ object: [String: Any], _ key: String) throws -> Data {
        let value = object[key] as? [String: Any] ?? object
        return try Base64URL.decode(value["b64u"] as! String)
    }

    private func encoded(_ object: [String: Any], _ key: String) -> String {
        (object[key] as! [String: Any])["b64u"] as! String
    }
}
