import Foundation

public struct LinkPeerCredentials: Sendable {
    public let relayURL: String
    public let deviceId: String
    public let deviceToken: String
    public let hostId: String
    public let hostPublicKey: Data
    public let devicePrivateKey: Data

    public init(relayURL: String, deviceId: String, deviceToken: String, hostId: String, hostPublicKey: Data, devicePrivateKey: Data) {
        self.relayURL = relayURL
        self.deviceId = deviceId
        self.deviceToken = deviceToken
        self.hostId = hostId
        self.hostPublicKey = hostPublicKey
        self.devicePrivateKey = devicePrivateKey
    }
}

public enum LinkPeerError: Error, LocalizedError, Sendable {
    case handshakeRejected(String)
    case handshakeFailed
    case invalidResponse
    case invalidIdempotencyKey
    case requestTimeout
    case disconnected(Int?)
    case revoked
    case rpc(code: String, message: String)

    public var errorDescription: String? {
        switch self {
        case .handshakeRejected(let code): "The computer rejected this pairing (\(code))."
        case .handshakeFailed: "The encrypted connection could not be established."
        case .invalidResponse: "The computer returned an invalid Link response."
        case .invalidIdempotencyKey: "The Link idempotency key is invalid."
        case .requestTimeout: "The computer did not answer in time."
        case .disconnected(let code): code == 4404 ? "Host offline. Reconnecting automatically." : "Reconnecting to your host."
        case .revoked: "Pairing revoked"
        case .rpc(_, let message): message
        }
    }
}

public actor LinkPeer {
    private let credentials: LinkPeerCredentials
    private let transport: any LinkTransport
    private let handshakeTimeout: Duration
    private let silenceTimeout: Duration
    private let watchdogInterval: Duration
    private var watchdogTask: Task<Void, Never>?
    private var handshakeStarted = ContinuousClock.now
    private var lastInbound = ContinuousClock.now
    private var cipher: LinkFrameCipher?
    private var receiveTask: Task<Void, Never>?
    private var pending: [String: PendingRequest] = [:]
    private var eventContinuation: AsyncStream<Data>.Continuation
    private let eventValues: AsyncStream<Data>
    private var closeContinuation: AsyncStream<Int?>.Continuation
    private let closeValues: AsyncStream<Int?>
    private var isClosed = false
    private var hasSentInitialHello = false
    private var sendTail: Task<Void, Never>?

    public init(credentials: LinkPeerCredentials, transport: (any LinkTransport)? = nil, handshakeTimeout: Duration = .seconds(15), silenceTimeout: Duration = .seconds(60), watchdogInterval: Duration = .seconds(5)) {
        precondition(handshakeTimeout > .zero && silenceTimeout > .zero && watchdogInterval > .zero)
        self.credentials = credentials
        self.transport = transport ?? WebSocketTransport(relayURL: credentials.relayURL, deviceToken: credentials.deviceToken)
        self.handshakeTimeout = handshakeTimeout
        self.silenceTimeout = silenceTimeout
        self.watchdogInterval = watchdogInterval
        (eventValues, eventContinuation) = AsyncStream<Data>.makeStream(bufferingPolicy: .bufferingNewest(512))
        (closeValues, closeContinuation) = AsyncStream<Int?>.makeStream(bufferingPolicy: .bufferingNewest(1))
    }

    public func connect() async throws {
        do { try await establish() }
        catch {
            let code = await transport.closeCode()
            await terminate(code: code)
            if code == 4401 { throw LinkPeerError.revoked }
            throw error
        }
    }

    private func establish() async throws {
        guard !isClosed else { throw LinkPeerError.disconnected(nil) }
        handshakeStarted = .now
        lastInbound = .now
        watchdogTask = Task { await self.watchConnection() }
        try await transport.open()
        guard !isClosed else { throw LinkPeerError.disconnected(nil) }
        let ephemeral = LinkKeyPair.generate()
        let hello: [String: Any] = [
            "type": "hello",
            "v": 1,
            "deviceId": credentials.deviceId,
            "eph": Base64URL.encode(ephemeral.publicKey),
            "nonce": Base64URL.encode(Self.randomBytes(count: 32)),
        ]
        try await sendOuter(["t": "hs", "data": hello])

        while !isClosed {
            let outer = try await receiveOuter()
            guard outer["t"] as? String == "hs", let ack = outer["data"] as? [String: Any] else {
                if outer["t"] as? String == "ping" { try await sendOuter(["t": "pong"]); continue }
                throw LinkPeerError.handshakeFailed
            }
            if ack["type"] as? String == "hs_error" {
                let code = ack["code"] as? String ?? "unknown"
                if code == "revoked" || code == "unknown_device" { throw LinkPeerError.revoked }
                throw LinkPeerError.handshakeRejected(code)
            }
            guard ack["type"] as? String == "hello_ack", ack["v"] as? Int == 1,
                  ack["hostId"] as? String == credentials.hostId,
                  let peerEphemeral = ack["eph"] as? String else { throw LinkPeerError.handshakeFailed }
            let keys = try LinkHandshake.deriveDeviceKeys(
                deviceStaticPrivateKey: credentials.devicePrivateKey,
                hostStaticPublicKey: credentials.hostPublicKey,
                deviceEphemeralPrivateKey: ephemeral.privateKey,
                hostEphemeralPublicKey: Base64URL.decode(peerEphemeral, length: 32),
                hello: hello,
                helloAck: ack
            )
            cipher = try LinkFrameCipher(
                sendKey: keys.deviceToHostKey,
                receiveKey: keys.hostToDeviceKey,
                sessionId: keys.sessionId
            )
            receiveTask = Task { await self.receiveLoop() }
            return
        }
        throw LinkPeerError.disconnected(nil)
    }

    public func request(method: String, params: Data, idem: String? = nil, timeout: TimeInterval = 15) async throws -> Data {
        guard !isClosed, let cipher else { throw LinkPeerError.disconnected(nil) }
        if !hasSentInitialHello, method != "host.hello" { throw LinkPeerError.handshakeFailed }
        let id = try ULID.generate()
        let data = try LinkRequestEncoder.encode(id: id, method: method, params: params, idem: idem)
        var nextCipher = cipher
        let frame = try nextCipher.seal(data)
        self.cipher = nextCipher
        if method == "host.hello" { hasSentInitialHello = true }

        return try await withCheckedThrowingContinuation { continuation in
            let timeoutTask = Task {
                try? await Task.sleep(for: .seconds(timeout))
                self.failRequest(id, error: LinkPeerError.requestTimeout)
            }
            pending[id] = PendingRequest(method: method, continuation: continuation, timeoutTask: timeoutTask)
            let previousSend = sendTail
            let queuedSend = Task.detached { [self] in
                await previousSend?.value
                do {
                    try await sendOuter(["t": "frame", "data": Base64URL.encode(frame)])
                } catch {
                    await failRequest(id, error: error)
                }
            }
            sendTail = queuedSend
        }
    }

    public func incomingMessages() -> AsyncStream<Data> { eventValues }

    public func waitUntilClosed() async -> Int? {
        for await code in closeValues { return code }
        return nil
    }

    public func close() async {
        await terminate(code: await transport.closeCode())
    }

    private func receiveLoop() async {
        do {
            while !Task.isCancelled {
                let outer = try await receiveOuter()
                switch outer["t"] as? String {
                case "frame":
                    guard let encoded = outer["data"] as? String else { throw LinkPeerError.invalidResponse }
                    var cipher = try copyCipher()
                    let plaintext = try cipher.open(Base64URL.decode(encoded))
                    replaceCipher(cipher)
                    try await handle(plaintext)
                case "ping": try await sendOuter(["t": "pong"])
                case "pong": continue
                case "auth.ok": continue
                default: throw LinkPeerError.invalidResponse
                }
            }
        } catch {
            await terminate(code: await transport.closeCode())
        }
    }

    private func watchConnection() async {
        while !Task.isCancelled && !isClosed {
            do { try await Task.sleep(for: watchdogInterval) } catch { return }
            let now = ContinuousClock.now
            if (cipher == nil && now - handshakeStarted >= handshakeTimeout) || now - lastInbound >= silenceTimeout {
                await terminate(code: nil)
                return
            }
        }
    }

    private func handle(_ data: Data) async throws {
        guard let message = try JSONSerialization.jsonObject(with: data) as? [String: Any],
              let type = message["type"] as? String else { throw LinkPeerError.invalidResponse }
        if type == "response" {
            guard let id = message["id"] as? String, let request = pending[id] else { return }
            if request.method == "host.read", message["ok"] as? Bool == true,
               let result = message["result"] as? [String: Any], let metadata = result["transfer"] as? [String: Any] {
                guard request.transfer == nil else { throw LinkPeerError.invalidResponse }
                let transfer = try LinkReadTransfer(metadata)
                guard !pending.values.contains(where: { $0.transfer?.streamId == transfer.streamId }) else { throw LinkPeerError.invalidResponse }
                pending[id]?.transfer = transfer
                return
            }
            pending.removeValue(forKey: id)
            request.timeoutTask.cancel()
            if message["ok"] as? Bool == true,
               let result = message["result"], JSONSerialization.isValidJSONObject(result) {
                request.continuation.resume(returning: try CanonicalJSON.data(result))
            } else if let error = message["error"] as? [String: Any] {
                request.continuation.resume(throwing: LinkPeerError.rpc(
                    code: error["code"] as? String ?? "internal",
                    message: error["message"] as? String ?? "The computer rejected the request."
                ))
            } else {
                request.continuation.resume(throwing: LinkPeerError.invalidResponse)
            }
        } else if type == "stream", let streamId = message["streamId"] as? String,
                  let id = pending.first(where: { $0.value.transfer?.streamId == streamId })?.key,
                  var transfer = pending[id]?.transfer {
            if let result = try transfer.append(message), let request = pending.removeValue(forKey: id) {
                request.timeoutTask.cancel()
                request.continuation.resume(returning: result)
            } else {
                pending[id]?.transfer = transfer
            }
        } else if type == "event" || type == "stream" {
            eventContinuation.yield(data)
        } else {
            throw LinkPeerError.invalidResponse
        }
    }

    private func sendOuter(_ object: [String: Any]) async throws {
        let data = try JSONSerialization.data(withJSONObject: object, options: [.fragmentsAllowed, .withoutEscapingSlashes])
        guard let text = String(data: data, encoding: .utf8) else { throw LinkPeerError.invalidResponse }
        try await transport.send(text)
    }

    private func receiveOuter() async throws -> [String: Any] {
        let text = try await transport.receiveText()
        guard let data = text.data(using: .utf8), let object = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            throw LinkPeerError.invalidResponse
        }
        lastInbound = .now
        return object
    }

    private func copyCipher() throws -> LinkFrameCipher {
        guard let cipher else { throw LinkPeerError.disconnected(nil) }
        return cipher
    }

    private func replaceCipher(_ cipher: LinkFrameCipher) { self.cipher = cipher }

    private func failRequest(_ id: String, error: Error) {
        guard let request = pending.removeValue(forKey: id) else { return }
        request.timeoutTask.cancel()
        request.continuation.resume(throwing: error)
    }

    private func terminate(code: Int?) async {
        guard !isClosed else { return }
        isClosed = true
        watchdogTask?.cancel()
        watchdogTask = nil
        receiveTask?.cancel()
        receiveTask = nil
        let error: Error = code == 4401 ? LinkPeerError.revoked : LinkPeerError.disconnected(code)
        for request in pending.values {
            request.timeoutTask.cancel()
            request.continuation.resume(throwing: error)
        }
        pending.removeAll()
        eventContinuation.finish()
        await transport.close()
        closeContinuation.yield(code)
        closeContinuation.finish()
    }

    private static func randomBytes(count: Int) -> Data {
        var generator = SystemRandomNumberGenerator()
        return Data((0..<count).map { _ in UInt8.random(in: .min ... .max, using: &generator) })
    }
}

private struct PendingRequest {
    let method: String
    let continuation: CheckedContinuation<Data, Error>
    let timeoutTask: Task<Void, Never>
    var transfer: LinkReadTransfer?
}
