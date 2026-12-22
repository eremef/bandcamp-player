import CommonCrypto
import ExpoModulesCore
import Foundation
import Network
import Security

private final class PinnedWebSocketDelegate: NSObject, URLSessionDelegate, URLSessionWebSocketDelegate {
    let expectedFingerprint: String?
    var emit: ((String, [String: Any]) -> Void)?

    init(expectedFingerprint: String?) {
        self.expectedFingerprint = expectedFingerprint?.replacingOccurrences(of: ":", with: "").lowercased()
    }

    func urlSession(
        _ session: URLSession,
        didReceive challenge: URLAuthenticationChallenge,
        completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void
    ) {
        guard challenge.protectionSpace.authenticationMethod == NSURLAuthenticationMethodServerTrust,
              let trust = challenge.protectionSpace.serverTrust,
              let expectedFingerprint,
              SecTrustGetCertificateCount(trust) > 0 else {
            completionHandler(.cancelAuthenticationChallenge, nil)
            return
        }

        guard let certificates = SecTrustCopyCertificateChain(trust) as? [SecCertificate],
              let pinnedAuthority = certificates.last else {
            emit?("onError", ["message": "The desktop certificate could not be verified", "kind": "trust-failure"])
            completionHandler(.cancelAuthenticationChallenge, nil)
            return
        }
        guard fingerprint(of: pinnedAuthority) == expectedFingerprint else {
            emit?("onError", ["message": "The desktop certificate does not match the paired host", "kind": "trust-mismatch"])
            completionHandler(.cancelAuthenticationChallenge, nil)
            return
        }
        guard SecTrustSetAnchorCertificates(trust, [pinnedAuthority] as CFArray) == errSecSuccess,
              SecTrustSetAnchorCertificatesOnly(trust, true) == errSecSuccess else {
            emit?("onError", ["message": "The paired desktop certificate could not be validated", "kind": "trust-failure"])
            completionHandler(.cancelAuthenticationChallenge, nil)
            return
        }

        var trustError: CFError?
        if SecTrustEvaluateWithError(trust, &trustError) {
            completionHandler(.useCredential, URLCredential(trust: trust))
        } else {
            emit?("onError", ["message": "The paired desktop certificate failed validation", "kind": "trust-failure"])
            completionHandler(.cancelAuthenticationChallenge, nil)
        }
    }

    func urlSession(_ session: URLSession, webSocketTask: URLSessionWebSocketTask, didOpenWithProtocol selectedProtocol: String?) {
        emit?("onOpen", [:])
    }

    func urlSession(_ session: URLSession, webSocketTask: URLSessionWebSocketTask, didCloseWith closeCode: URLSessionWebSocketTask.CloseCode, reason: Data?) {
        let reasonText = reason.flatMap { String(data: $0, encoding: .utf8) } ?? ""
        emit?("onClose", ["code": closeCode.rawValue, "reason": reasonText])
    }

    private func fingerprint(of certificate: SecCertificate) -> String {
        let data = SecCertificateCopyData(certificate) as Data
        var digest = [UInt8](repeating: 0, count: Int(CC_SHA256_DIGEST_LENGTH))
        _ = data.withUnsafeBytes { bytes in
            CC_SHA256(bytes.baseAddress, CC_LONG(data.count), &digest)
        }
        return digest.map { String(format: "%02x", $0) }.joined()
    }
}

public final class PinnedWebSocketModule: Module {
    private var socket: URLSessionWebSocketTask?
    private var session: URLSession?
    private var socketDelegate: PinnedWebSocketDelegate?
    private let attemptLock = NSLock()
    private var activeAttemptId: Int?
    private var latestAttemptId = 0
    private let routeMonitor = NWPathMonitor()
    private let routeQueue = DispatchQueue(label: "xyz.eremef.pinnedwebsocket.route")
    private var currentPath: NWPath?

    public func definition() -> ModuleDefinition {
        Name("PinnedWebSocket")
        Events("onOpen", "onMessage", "onClose", "onError")

        AsyncFunction("connect") { (urlString: String, caFingerprint: String?, attemptId: Int, networkId: String?, recovery: Bool) throws -> Bool in
            self.attemptLock.lock()
            guard attemptId > self.latestAttemptId else {
                self.attemptLock.unlock()
                return false
            }
            self.latestAttemptId = attemptId
            self.activeAttemptId = attemptId
            let previousSocket = self.socket
            let previousSession = self.session
            self.socket = nil
            self.session = nil
            self.socketDelegate = nil
            self.attemptLock.unlock()
            previousSocket?.cancel(with: .goingAway, reason: nil)
            previousSession?.invalidateAndCancel()

            guard let url = URL(string: urlString),
                  ["ws", "wss"].contains(url.scheme?.lowercased() ?? "") else {
                throw NSError(domain: "PinnedWebSocket", code: 1, userInfo: [NSLocalizedDescriptionKey: "Unsupported remote URL"])
            }
            if recovery {
                guard let networkId, self.isCurrentWifiRoute(networkId) else { return false }
            }
            if url.scheme?.lowercased() == "wss" && caFingerprint == nil {
                throw NSError(domain: "PinnedWebSocket", code: 2, userInfo: [NSLocalizedDescriptionKey: "A pinned desktop certificate is required for safe connections"])
            }

            let delegate = PinnedWebSocketDelegate(expectedFingerprint: url.scheme?.lowercased() == "wss" ? caFingerprint : nil)
            delegate.emit = { [weak self, weak delegate] event, payload in
                guard let self, let delegate, self.socketDelegate === delegate, self.isActive(attemptId) else { return }
                var eventPayload = payload
                eventPayload["attemptId"] = attemptId
                self.sendEvent(event, eventPayload)
            }
            let configuration = URLSessionConfiguration.default
            configuration.allowsCellularAccess = !recovery
            let session = URLSession(configuration: configuration, delegate: delegate, delegateQueue: nil)
            let task = session.webSocketTask(with: url)
            self.attemptLock.lock()
            guard self.activeAttemptId == attemptId else {
                self.attemptLock.unlock()
                session.invalidateAndCancel()
                return false
            }
            self.socketDelegate = delegate
            self.session = session
            self.socket = task
            self.attemptLock.unlock()
            if recovery {
                guard let networkId, self.isCurrentWifiRoute(networkId), self.isActive(attemptId) else {
                    self.closeSocket(attemptId: attemptId)
                    return false
                }
            }
            task.resume()
            self.receiveNext(task, attemptId: attemptId)
            return true
        }

        Function("send") { (data: String, attemptId: Int) -> Bool in
            guard self.isActive(attemptId), let socket = self.socket else { return false }
            socket.send(.string(data)) { [weak self] error in
                if error != nil, let self, self.isActive(attemptId) {
                    self.sendEvent("onError", ["attemptId": attemptId, "message": "Remote connection failed.", "kind": "transport"])
                }
            }
            return true
        }

        Function("close") { (attemptId: Int) in
            self.closeSocket(attemptId: attemptId)
        }

        OnCreate {
            self.routeMonitor.pathUpdateHandler = { [weak self] path in
                self?.currentPath = path
            }
            self.routeMonitor.start(queue: self.routeQueue)
        }

        OnDestroy {
            self.closeSocket()
            self.routeMonitor.cancel()
        }
    }

    private func receiveNext(_ task: URLSessionWebSocketTask, attemptId: Int) {
        task.receive { [weak self] result in
            guard let self, self.isActive(attemptId), self.socket === task else { return }
            switch result {
            case .success(let message):
                if case .string(let text) = message {
                    self.sendEvent("onMessage", ["attemptId": attemptId, "data": text])
                }
                self.receiveNext(task, attemptId: attemptId)
            case .failure(let error):
                let kind = (error as NSError).domain == NSURLErrorDomain ? "transport" : "trust-failure"
                self.sendEvent("onError", ["attemptId": attemptId, "message": "Remote connection failed.", "kind": kind])
                self.sendEvent("onClose", ["attemptId": attemptId, "code": 1006, "reason": "Connection failed"])
            }
        }
    }

    private func closeSocket(attemptId: Int? = nil) {
        attemptLock.lock()
        if let attemptId, activeAttemptId != attemptId {
            attemptLock.unlock()
            return
        }
        activeAttemptId = nil
        let currentSocket = socket
        let currentSession = session
        socket = nil
        session = nil
        socketDelegate = nil
        attemptLock.unlock()
        currentSocket?.cancel(with: .normalClosure, reason: nil)
        currentSession?.invalidateAndCancel()
    }

    private func isActive(_ attemptId: Int) -> Bool {
        attemptLock.lock()
        defer { attemptLock.unlock() }
        return activeAttemptId == attemptId
    }

    private func isCurrentWifiRoute(_ expectedNetworkId: String) -> Bool {
        let path = currentPath ?? routeMonitor.currentPath
        let wifiInterfaces = path.availableInterfaces.filter { $0.type == .wifi }
        return path.status == .satisfied && path.usesInterfaceType(.wifi) &&
            wifiInterfaces.count == 1 && wifiInterfaces.first?.name == expectedNetworkId
    }
}
