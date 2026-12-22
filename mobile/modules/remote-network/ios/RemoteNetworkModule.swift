import Darwin
import ExpoModulesCore
import Foundation
import Network
import NetworkExtension
import CoreLocation

private final class RemoteLocationPermissionDelegate: NSObject, CLLocationManagerDelegate {
    var completion: ((Bool) -> Void)?

    func locationManagerDidChangeAuthorization(_ manager: CLLocationManager) {
        let status = manager.authorizationStatus
        guard status != .notDetermined else { return }
        completion?(status == .authorizedAlways || status == .authorizedWhenInUse)
        completion = nil
    }
}

private final class RemoteBrowseSession {
    let id: String
    let networkId: String
    let networkFingerprint: String
    let browser: NetServiceBrowser
    var services: [ObjectIdentifier: NetService] = [:]
    var timeout: DispatchWorkItem?

    init(id: String, networkId: String, networkFingerprint: String, browser: NetServiceBrowser) {
        self.id = id
        self.networkId = networkId
        self.networkFingerprint = networkFingerprint
        self.browser = browser
    }
}

public final class RemoteNetworkModule: Module, NetServiceBrowserDelegate, NetServiceDelegate {
    private let pathMonitor = NWPathMonitor()
    private let pathQueue = DispatchQueue(label: "xyz.eremef.remotenetwork.path")
    private var currentPath: NWPath?
    private var pathGeneration = 0
    private var browsing: [String: RemoteBrowseSession] = [:]
    private var locationManager: CLLocationManager?
    private var locationPermissionDelegate: RemoteLocationPermissionDelegate?

    public func definition() -> ModuleDefinition {
        Name("RemoteNetwork")
        Events("linkChanged", "serviceFound", "browseFinished")

        OnCreate {
            self.pathMonitor.pathUpdateHandler = { [weak self] path in
                DispatchQueue.main.async {
                    guard let self else { return }
                    self.currentPath = path
                    self.pathGeneration += 1
                    let generation = self.pathGeneration
                    for id in Array(self.browsing.keys) {
                        self.finishBrowse(id: id)
                    }
                    self.sendEvent("linkChanged", self.snapshot(for: path, ssid: nil))
                    self.refreshSSID(for: path) { [weak self] ssid in
                        guard let self, self.pathGeneration == generation else { return }
                        self.sendEvent("linkChanged", self.snapshot(for: path, ssid: ssid))
                    }
                }
            }
            self.pathMonitor.start(queue: self.pathQueue)
        }

        AsyncFunction("getSnapshot") { (promise: Promise) in
            DispatchQueue.main.async {
                let path = self.currentPath ?? self.pathMonitor.currentPath
                let generation = self.pathGeneration
                self.refreshSSID(for: path) { ssid in
                    if self.pathGeneration == generation {
                        promise.resolve(self.snapshot(for: path, ssid: ssid))
                    } else {
                        let latestPath = self.currentPath ?? self.pathMonitor.currentPath
                        promise.resolve(self.snapshot(for: latestPath, ssid: nil))
                    }
                }
            }
        }

        Function("startBrowse") { (id: String, timeoutMs: Int) in
            DispatchQueue.main.async {
                self.startBrowse(id: id, timeoutMs: timeoutMs)
            }
        }

        Function("cancelBrowse") { (id: String) in
            DispatchQueue.main.async {
                self.finishBrowse(id: id)
            }
        }

        AsyncFunction("requestWifiIdentityPermission") { (promise: Promise) in
            DispatchQueue.main.async {
                let manager = CLLocationManager()
                let delegate = RemoteLocationPermissionDelegate()
                self.locationManager = manager
                self.locationPermissionDelegate = delegate
                manager.delegate = delegate
                delegate.completion = { [weak self] granted in
                    promise.resolve(granted)
                    self?.locationPermissionDelegate = nil
                }
                if manager.authorizationStatus == .notDetermined {
                    manager.requestWhenInUseAuthorization()
                } else {
                    delegate.completion?(manager.authorizationStatus == .authorizedAlways || manager.authorizationStatus == .authorizedWhenInUse)
                    delegate.completion = nil
                }
            }
        }

        OnDestroy {
            self.pathMonitor.cancel()
            DispatchQueue.main.async {
                for id in Array(self.browsing.keys) {
                    self.finishBrowse(id: id, emitFinished: false)
                }
            }
        }
    }

    private func startBrowse(id: String, timeoutMs: Int) {
        guard !id.isEmpty, browsing[id] == nil,
              let path = currentPath ?? Optional(pathMonitor.currentPath),
              path.status == .satisfied, path.usesInterfaceType(.wifi),
              let networkId = wifiInterfaceName(for: path),
              let networkFingerprint = networkFingerprint(for: path) else {
            sendEvent("browseFinished", ["browseId": id])
            return
        }

        let browser = NetServiceBrowser()
        browser.delegate = self
        let session = RemoteBrowseSession(id: id, networkId: networkId, networkFingerprint: networkFingerprint, browser: browser)
        browsing[id] = session
        let boundedTimeout = min(max(timeoutMs, 1), 5_000)
        let work = DispatchWorkItem { [weak self] in
            self?.finishBrowse(id: id)
        }
        session.timeout = work
        DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(boundedTimeout), execute: work)
        browser.searchForServices(ofType: "_beta-remote._tcp.", inDomain: "local.")
    }

    private func finishBrowse(id: String, emitFinished: Bool = true) {
        guard let session = browsing.removeValue(forKey: id) else { return }
        session.timeout?.cancel()
        session.browser.stop()
        session.browser.delegate = nil
        for service in session.services.values {
            service.stop()
            service.delegate = nil
        }
        session.services.removeAll()
        if emitFinished {
            sendEvent("browseFinished", ["browseId": id])
        }
    }

    public func netServiceBrowser(_ browser: NetServiceBrowser, didFind service: NetService, moreComing: Bool) {
        guard let session = session(for: browser) else { return }
        let key = ObjectIdentifier(service)
        guard session.services[key] == nil else { return }
        session.services[key] = service
        service.delegate = self
        service.resolve(withTimeout: 2)
    }

    public func netServiceBrowser(_ browser: NetServiceBrowser, didNotSearch errorDict: [String: NSNumber]) {
        guard let session = session(for: browser) else { return }
        finishBrowse(id: session.id)
    }

    public func netServiceDidResolveAddress(_ sender: NetService) {
        guard let session = browsing.values.first(where: { $0.services[ObjectIdentifier(sender)] != nil }),
              let path = currentPath,
              RemoteNetworkRoute.isCurrentBrowse(
                  connected: path.status == .satisfied,
                  usesWifi: path.usesInterfaceType(.wifi),
                  interfaceName: wifiInterfaceName(for: path),
                  networkFingerprint: networkFingerprint(for: path),
                  expectedInterfaceName: session.networkId,
                  expectedNetworkFingerprint: session.networkFingerprint,
              ) else { return }

        for address in sender.addresses ?? [] {
            guard sender.port > 0, sender.port <= 65_535,
                  let host = Self.ipv4Host(address), Self.isUsableIPv4(host) else { continue }
            sendEvent("serviceFound", [
                "browseId": session.id,
                "host": host,
                "port": sender.port,
                "networkId": session.networkId,
            ])
        }
        sender.stop()
        session.services.removeValue(forKey: ObjectIdentifier(sender))
    }

    public func netService(_ sender: NetService, didNotResolve errorDict: [String: NSNumber]) {
        guard let session = browsing.values.first(where: { $0.services[ObjectIdentifier(sender)] != nil }) else { return }
        sender.stop()
        session.services.removeValue(forKey: ObjectIdentifier(sender))
    }

    private func session(for browser: NetServiceBrowser) -> RemoteBrowseSession? {
        browsing.values.first { $0.browser === browser }
    }

    private func refreshSSID(for path: NWPath, completion: ((String?) -> Void)? = nil) {
        guard path.status == .satisfied, path.usesInterfaceType(.wifi) else {
            completion?(nil)
            return
        }
        NEHotspotNetwork.fetchCurrent { network in
            let ssid = network?.ssid
            completion?(ssid?.isEmpty == false ? ssid : nil)
        }
    }

    private func snapshot(for path: NWPath, ssid: String?) -> [String: Any] {
        let transport: String
        if path.status != .satisfied {
            transport = path.status == .unsatisfied ? "none" : "unknown"
        } else if path.usesInterfaceType(.wifi) {
            transport = "wifi"
        } else if path.usesInterfaceType(.cellular) {
            transport = "cellular"
        } else {
            transport = "other"
        }

        let interfaceName = transport == "wifi" ? wifiInterfaceName(for: path) : nil
        let address = interfaceName.flatMap(Self.ipv4Address)
        return [
            "connected": path.status == .satisfied,
            "transport": transport,
            "networkId": interfaceName as Any? ?? NSNull(),
            "ssid": ssid as Any? ?? NSNull(),
            "ipv4": address?.host as Any? ?? NSNull(),
            "prefixLength": address?.prefix as Any? ?? NSNull(),
        ]
    }

    private func wifiInterfaceName(for path: NWPath) -> String? {
        RemoteNetworkRoute.uniqueWifiInterfaceName(
            path.availableInterfaces.filter { $0.type == .wifi }.map(\.name),
        )
    }

    private func networkFingerprint(for path: NWPath) -> String? {
        guard let interfaceName = wifiInterfaceName(for: path),
              let address = Self.ipv4Address(interfaceName) else { return nil }
        return "\(interfaceName):\(address.host)/\(address.prefix)"
    }

    private static func ipv4Address(_ interfaceName: String) -> (host: String, prefix: Int)? {
        var head: UnsafeMutablePointer<ifaddrs>?
        guard getifaddrs(&head) == 0, let first = head else { return nil }
        defer { freeifaddrs(head) }

        var current: UnsafeMutablePointer<ifaddrs>? = first
        while let item = current {
            let entry = item.pointee
            current = entry.ifa_next
            guard String(cString: entry.ifa_name) == interfaceName,
                  let address = entry.ifa_addr, Int32(address.pointee.sa_family) == AF_INET,
                  let netmaskAddress = entry.ifa_netmask else { continue }
            let ipv4 = address.withMemoryRebound(to: sockaddr_in.self, capacity: 1) { $0.pointee.sin_addr.s_addr }
            let mask = netmaskAddress.withMemoryRebound(to: sockaddr_in.self, capacity: 1) { $0.pointee.sin_addr.s_addr }
            let hostValue = UInt32(bigEndian: ipv4)
            let maskValue = UInt32(bigEndian: mask)
            guard let prefix = RemoteIPv4.prefixLength(mask: maskValue) else { return nil }
            let host = String(format: "%u.%u.%u.%u", (hostValue >> 24) & 255, (hostValue >> 16) & 255, (hostValue >> 8) & 255, hostValue & 255)
            return (host, prefix)
        }
        return nil
    }

    private static func ipv4Host(_ data: Data) -> String? {
        guard data.count >= MemoryLayout<sockaddr_in>.size else { return nil }
        return data.withUnsafeBytes { rawBuffer in
            guard let base = rawBuffer.baseAddress else { return nil }
            let address = base.assumingMemoryBound(to: sockaddr.self)
            guard Int32(address.pointee.sa_family) == AF_INET else { return nil }
            let ipv4 = base.assumingMemoryBound(to: sockaddr_in.self).pointee.sin_addr.s_addr
            let value = UInt32(bigEndian: ipv4)
            return String(format: "%u.%u.%u.%u", (value >> 24) & 255, (value >> 16) & 255, (value >> 8) & 255, value & 255)
        }
    }

    private static func isUsableIPv4(_ host: String) -> Bool {
        RemoteIPv4.isUsable(host)
    }
}

enum RemoteIPv4 {
    static func prefixLength(mask: UInt32) -> Int? {
        let prefix = mask.nonzeroBitCount
        let expectedMask: UInt32 = prefix == 0 ? 0 : UInt32.max << (32 - prefix)
        return mask == expectedMask ? prefix : nil
    }

    static func isUsable(_ host: String) -> Bool {
        let octets = host.split(separator: ".")
        let values = octets.compactMap { UInt8($0) }
        guard octets.count == 4, values.count == 4 else { return false }
        return values[0] != 0 && values[0] != 127 && values[0] < 224
    }
}

enum RemoteNetworkRoute {
    static func uniqueWifiInterfaceName(_ names: [String]) -> String? {
        guard names.count == 1, let name = names.first, !name.isEmpty else { return nil }
        return name
    }

    static func isCurrentBrowse(
        connected: Bool,
        usesWifi: Bool,
        interfaceName: String?,
        networkFingerprint: String?,
        expectedInterfaceName: String,
        expectedNetworkFingerprint: String,
    ) -> Bool {
        connected && usesWifi && interfaceName == expectedInterfaceName &&
            networkFingerprint == expectedNetworkFingerprint
    }
}
