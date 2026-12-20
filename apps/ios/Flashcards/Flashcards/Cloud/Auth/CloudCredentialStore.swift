import Foundation
import Security
import os

enum CloudCredentialStoreError: LocalizedError {
    case encodingFailed
    case decodingFailed
    case unexpectedStatus(OSStatus, String)

    var errorDescription: String? {
        switch self {
        case .encodingFailed:
            return "Cloud credentials could not be encoded for secure storage"
        case .decodingFailed:
            return "Cloud credentials stored in Keychain are invalid"
        case .unexpectedStatus(let status, let operation):
            return "Keychain \(operation) failed with status \(status)"
        }
    }
}

struct CloudCredentialSnapshot: Sendable {
    let credentials: StoredCloudCredentials?
    let revision: UUID
}

final class CloudCredentialStore: Sendable {
    private let storageQueue = DispatchQueue(label: "cloud-credential-storage", qos: .userInitiated)
    private let storageRevision = OSAllocatedUnfairLock<UUID?>(initialState: UUID())
    private let encoder: JSONEncoder
    private let decoder: JSONDecoder
    private let service: String
    private let account: String

    var revision: UUID {
        // Discovery must discard a read that sees the store mid-write.
        self.storageRevision.withLock { $0 } ?? UUID()
    }

    init(
        encoder: JSONEncoder = JSONEncoder(),
        decoder: JSONDecoder = JSONDecoder(),
        service: String = appBundleIdentifier() + ".cloud-auth",
        account: String = "primary"
    ) {
        self.encoder = encoder
        self.decoder = decoder
        self.service = service
        self.account = account
    }

    private var usesTestFileStorage: Bool {
        self.service.hasPrefix("tests-")
    }

    private var testStorageUrl: URL {
        let fileName = "\(self.service)-\(self.account)-cloud-credentials.json"
            .replacingOccurrences(of: "/", with: "-")
        return FileManager.default.temporaryDirectory
            .appendingPathComponent(fileName, isDirectory: false)
    }

    func loadCredentials() throws -> StoredCloudCredentials? {
        if self.usesTestFileStorage {
            return try self.loadCredentialsFromTestFile()
        }

        var result: CFTypeRef?
        let query: [CFString: Any] = [
            kSecClass: kSecClassGenericPassword,
            kSecAttrService: self.service,
            kSecAttrAccount: self.account,
            kSecReturnData: true,
            kSecMatchLimit: kSecMatchLimitOne,
        ]

        let status = SecItemCopyMatching(query as CFDictionary, &result)
        if status == errSecItemNotFound {
            return nil
        }

        guard status == errSecSuccess else {
            throw CloudCredentialStoreError.unexpectedStatus(status, "load")
        }

        guard let data = result as? Data else {
            throw CloudCredentialStoreError.decodingFailed
        }

        do {
            return try self.decoder.decode(StoredCloudCredentials.self, from: data)
        } catch {
            throw CloudCredentialStoreError.decodingFailed
        }
    }

    func loadCredentialSnapshot() async throws -> CloudCredentialSnapshot {
        try await withCheckedThrowingContinuation { continuation in
            self.storageQueue.async {
                continuation.resume(with: Result {
                    CloudCredentialSnapshot(credentials: try self.loadCredentials(), revision: self.revision)
                })
            }
        }
    }

    func replaceCredentialsForRefresh(
        credentials: StoredCloudCredentials,
        replacing expectedCredentials: StoredCloudCredentials,
        expectedRevision: UUID
    ) async throws -> UUID {
        try await withCheckedThrowingContinuation { continuation in
            self.storageQueue.async {
                continuation.resume(with: Result {
                    guard self.revision == expectedRevision,
                          try self.loadCredentials() == expectedCredentials else {
                        throw CancellationError()
                    }

                    return try self.writeCredentials {
                        try self.storeCredentials(credentials: credentials)
                    }
                })
            }
        }
    }

    @MainActor
    func saveCredentials(credentials: StoredCloudCredentials) throws {
        _ = try self.storageQueue.sync {
            try self.writeCredentials {
                try self.storeCredentials(credentials: credentials)
            }
        }
    }

    @MainActor
    func takeCredentialsForReset() throws -> StoredCloudCredentials? {
        try self.storageQueue.sync {
            let credentials = try self.loadCredentials()
            _ = try self.writeCredentials { try self.deleteCredentials() }
            return credentials
        }
    }

    @MainActor
    func clearCredentials() throws {
        _ = try self.storageQueue.sync {
            try self.writeCredentials {
                try self.deleteCredentials()
            }
        }
    }

    private func writeCredentials(_ write: () throws -> Void) throws -> UUID {
        let nextRevision = UUID()
        self.storageRevision.withLock { $0 = nil }
        defer { self.storageRevision.withLock { $0 = nextRevision } }
        try write()
        return nextRevision
    }

    private func storeCredentials(credentials: StoredCloudCredentials) throws {
        if self.usesTestFileStorage {
            try self.saveCredentialsToTestFile(credentials: credentials)
            return
        }

        let data: Data
        do {
            data = try self.encoder.encode(credentials)
        } catch {
            throw CloudCredentialStoreError.encodingFailed
        }

        let baseQuery: [CFString: Any] = [
            kSecClass: kSecClassGenericPassword,
            kSecAttrService: self.service,
            kSecAttrAccount: self.account,
        ]
        let attributes: [CFString: Any] = [
            kSecValueData: data,
            kSecAttrAccessible: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
        ]

        let status = SecItemAdd((baseQuery.merging(attributes, uniquingKeysWith: { _, right in right })) as CFDictionary, nil)
        if status == errSecDuplicateItem {
            let updateStatus = SecItemUpdate(baseQuery as CFDictionary, attributes as CFDictionary)
            guard updateStatus == errSecSuccess else {
                throw CloudCredentialStoreError.unexpectedStatus(updateStatus, "update")
            }
            return
        }

        guard status == errSecSuccess else {
            throw CloudCredentialStoreError.unexpectedStatus(status, "save")
        }
    }

    private func deleteCredentials() throws {
        if self.usesTestFileStorage {
            try self.clearCredentialsFromTestFile()
            return
        }

        let query: [CFString: Any] = [
            kSecClass: kSecClassGenericPassword,
            kSecAttrService: self.service,
            kSecAttrAccount: self.account,
        ]

        let status = SecItemDelete(query as CFDictionary)
        if status == errSecSuccess || status == errSecItemNotFound {
            return
        }

        throw CloudCredentialStoreError.unexpectedStatus(status, "delete")
    }

    private func loadCredentialsFromTestFile() throws -> StoredCloudCredentials? {
        let fileUrl = self.testStorageUrl
        guard FileManager.default.fileExists(atPath: fileUrl.path) else {
            return nil
        }

        let data = try Data(contentsOf: fileUrl)
        do {
            return try self.decoder.decode(StoredCloudCredentials.self, from: data)
        } catch {
            throw CloudCredentialStoreError.decodingFailed
        }
    }

    private func saveCredentialsToTestFile(credentials: StoredCloudCredentials) throws {
        let data: Data
        do {
            data = try self.encoder.encode(credentials)
        } catch {
            throw CloudCredentialStoreError.encodingFailed
        }

        try data.write(to: self.testStorageUrl, options: .atomic)
    }

    private func clearCredentialsFromTestFile() throws {
        let fileUrl = self.testStorageUrl
        guard FileManager.default.fileExists(atPath: fileUrl.path) else {
            return
        }

        try FileManager.default.removeItem(at: fileUrl)
    }
}
