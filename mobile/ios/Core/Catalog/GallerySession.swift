import Foundation
import CoreGraphics
import CryptoKit

struct GallerySession: Codable, Sendable, Equatable {
    let origin: URL
    let displayName: String
    let cookie: String
    let proof: String
    let expires: Date
    let scope: UUID
    var username: String?
    var role: String?
    var account: NASAccount?
    /// A secondary HTTPS origin explicitly authorized by the primary gallery.
    /// `origin` remains the immutable canonical identity for `scope`, caches, offline albums and renewal.
    var alternateOrigin: URL? = nil
    /// Currently active reachable origin (`origin` or `alternateOrigin`).
    var activeOrigin: URL? = nil

    // Never restore a runtime route or trust the unverified alternateOrigin from
    // older keychain records. Saving an alternate requires fresh primary approval.
    private enum CodingKeys: String, CodingKey {
        case origin, displayName, cookie, proof, expires, scope, username, role, account
        case alternateOrigin = "trustedAlternateOrigin"
    }

    // Keep synthesized equality route-sensitive for in-flight requests. Only
    // keychain comparisons can ignore a route change, never a credential change.
    func matchesStoredVersion(_ other: Self) -> Bool {
        withActiveOrigin(nil) == other.withActiveOrigin(nil)
    }

    var isLocked: Bool { cookie.isEmpty || expires <= Date() }

    var effectiveOrigin: URL {
        if let activeOrigin, activeOrigin == origin || activeOrigin == alternateOrigin {
            return activeOrigin
        }
        return origin
    }

    var isUsingAlternateOrigin: Bool {
        effectiveOrigin != origin
    }

    var preferredOrigins: [URL] {
        guard let alt = alternateOrigin, alt != origin else { return [origin] }
        let primaryLocal = Self.isLocalOrigin(origin)
        let altLocal = Self.isLocalOrigin(alt)
        if altLocal && !primaryLocal { return [alt, origin] }
        return [origin, alt]
    }

    func withActiveOrigin(_ target: URL?) -> Self {
        var copy = self
        if let target, target == origin || target == alternateOrigin {
            copy.activeOrigin = (target == origin) ? nil : target
        } else {
            copy.activeOrigin = nil
        }
        return copy
    }

    func withAlternateOrigin(_ target: URL?, approvedBy primary: NASAccess?) throws -> Self {
        var copy = self
        if let target, target != origin {
            guard let primary, primary.authenticated, let user = primary.currentUser,
                  account?.corresponds(to: user) == true else { throw GalleryError.differentAccount }
            let candidate = try Self.origin(target.absoluteString)
            guard let authorized = primary.trustedGalleryOrigins?.compactMap({ try? Self.origin($0) }).first(where: {
                $0.host?.lowercased() == candidate.host?.lowercased() && ($0.port ?? 443) == (candidate.port ?? 443)
            }) else { throw GalleryOriginError.notApproved }
            copy.alternateOrigin = authorized
        } else {
            copy.alternateOrigin = nil
        }
        if let active = copy.activeOrigin, active != copy.origin && active != copy.alternateOrigin {
            copy.activeOrigin = nil
        }
        return copy
    }

    static func isLocalOrigin(_ url: URL) -> Bool {
        guard url.scheme == "https", url.user == nil, url.password == nil,
              let rawHost = url.host(percentEncoded: false)?.lowercased() else { return false }
        let host = rawHost.trimmingCharacters(in: CharacterSet(charactersIn: "[]"))
        if host.hasSuffix(".local") || host.hasSuffix(".local.") { return true }
        let octets = host.split(separator: ".", omittingEmptySubsequences: false)
        if octets.count == 4, let b0 = UInt8(octets[0]), let b1 = UInt8(octets[1]),
           UInt8(octets[2]) != nil, UInt8(octets[3]) != nil {
            return b0 == 10 || (b0 == 172 && (16...31).contains(b1)) ||
                (b0 == 192 && b1 == 168) || (b0 == 169 && b1 == 254)
        }
        if host.contains(":") {
            let first = host.split(separator: ":", maxSplits: 1).first.map(String.init) ?? ""
            if let value = UInt16(first, radix: 16) {
                return (value & 0xffc0) == 0xfe80 || (value & 0xfe00) == 0xfc00
            }
        }
        return false
    }

    var locked: Self {
        Self(origin: origin, displayName: displayName, cookie: "", proof: "", expires: expires,
             scope: scope, username: username, role: role, account: account,
             alternateOrigin: alternateOrigin, activeOrigin: nil)
    }

    var isGlobalAdmin: Bool {
        guard role == "admin" else { return false }
        if let account {
            if let accRole = account.role, accRole != "admin" { return false }
            if account.allowedLibraryIds != nil { return false }
        }
        return true
    }

    var isReadOnly: Bool {
        role == "viewer" || account?.role == "viewer"
    }

    func invalidated(by error: Error, now: Date = Date()) -> Bool {
        switch error {
        case GalleryError.loginRejected(let id, let end): return scope == id && expires == end
        case GalleryError.expired: return expires <= now
        default: return false
        }
    }

    static func origin(_ input: String) throws -> URL {
        guard let url = URL(string: input.trimmingCharacters(in: .whitespacesAndNewlines)),
              url.scheme == "https", url.host?.isEmpty == false, url.user == nil, url.password == nil,
              url.query == nil, url.fragment == nil, url.path.isEmpty || url.path == "/" else {
            throw GalleryError.address
        }
        return url
    }

    /// Parses either a direct HTTPS web gallery URL (stripping path/query/fragment)
    /// or a Lumina pairing QR payload (JSON/URL containing a `gallery` field).
    static func parseScannedOrigin(_ raw: String) -> String? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        func normalizeOrigin(_ candidate: String) -> String? {
            guard var comps = URLComponents(string: candidate.trimmingCharacters(in: .whitespacesAndNewlines)),
                  comps.scheme == "https", comps.host?.isEmpty == false,
                  comps.user == nil, comps.password == nil else { return nil }
            comps.path = ""
            comps.query = nil
            comps.fragment = nil
            guard let normalized = comps.url, (try? Self.origin(normalized.absoluteString)) != nil else { return nil }
            return normalized.absoluteString
        }
        if trimmed.hasPrefix("{"), let data = trimmed.data(using: .utf8),
           let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
            if let gallery = obj["gallery"] as? String, let resolved = normalizeOrigin(gallery) {
                return resolved
            }
            return nil
        }
        if let comps = URLComponents(string: trimmed),
           let gallery = comps.queryItems?.first(where: { $0.name == "gallery" })?.value,
           let resolved = normalizeOrigin(gallery) {
            return resolved
        }
        return normalizeOrigin(trimmed)
    }

    func request(_ path: String, query: [String: String] = [:], extraCookie: String? = nil) throws -> URLRequest {
        try request(at: effectiveOrigin, path: path, query: query, extraCookie: extraCookie)
    }

    func request(at targetOrigin: URL, path: String, query: [String: String] = [:],
                 extraCookie: String? = nil) throws -> URLRequest {
        guard !isLocked else { throw GalleryError.expired }
        guard targetOrigin == origin || targetOrigin == alternateOrigin else { throw GalleryError.address }
        var url = targetOrigin.appending(path: "api/" + path)
        if !query.isEmpty {
            url.append(queryItems: query.sorted { $0.key < $1.key }.map { URLQueryItem(name: $0.key, value: $0.value) })
            // Fastify treats a literal plus as a space in search terms and folder names.
            guard let encoded = URL(string: url.absoluteString.replacingOccurrences(of: "+", with: "%2B")) else {
                throw GalleryError.address
            }
            url = encoded
        }
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 25)
        let combinedCookie = if let extraCookie, !extraCookie.isEmpty { "\(cookie); \(extraCookie)" } else { cookie }
        request.setValue(combinedCookie, forHTTPHeaderField: "Cookie")
        request.setValue(proof, forHTTPHeaderField: "X-Lumina-Session-Proof")
        request.httpShouldHandleCookies = false
        return request
    }
}

enum GalleryOriginError: LocalizedError {
    case notApproved
    var errorDescription: String? {
        String(localized: "主相册未授权该备用地址。请检查服务版本和 LUMINA_TRUSTED_GALLERY_ORIGINS 设置。")
    }
}
