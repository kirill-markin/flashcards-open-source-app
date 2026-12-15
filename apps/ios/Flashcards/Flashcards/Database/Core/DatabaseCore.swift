import Foundation
import SQLite3

enum SQLiteValue {
    case integer(Int64)
    case real(Double)
    case text(String)
    case null
}

let sqliteTransient = unsafeBitCast(-1, to: sqlite3_destructor_type.self)
let defaultSchedulerAlgorithm: String = defaultSchedulerSettingsConfig.algorithm

final class DatabaseCore {
    let databaseURL: URL
    let connection: OpaquePointer
    let encoder: JSONEncoder
    let decoder: JSONDecoder
    /// Workspace id inserted when initialization bootstrapped the first local
    /// workspace row on a brand-new device, and `nil` otherwise — including
    /// after `resetForAccountDeletion()`, which recreates the workspace on a
    /// device that is not new.
    private(set) var createdDefaultWorkspaceId: String?
    private var isClosed: Bool

    convenience init() throws {
        try self.init(databaseURL: Self.defaultDatabaseURL())
    }

    convenience init(databaseURL: URL) throws {
        try FileManager.default.createDirectory(
            at: databaseURL.deletingLastPathComponent(),
            withIntermediateDirectories: true,
            attributes: nil
        )
        try self.init(databaseURL: databaseURL, flags: SQLITE_OPEN_CREATE | SQLITE_OPEN_READWRITE)
        try self.enableForeignKeys()
        try self.enableWriteAheadLogging()
        try LocalDatabaseMigrator(core: self).migrate()
        self.createdDefaultWorkspaceId = try LocalDatabaseBootstrapper(core: self).ensureDefaultState()
    }

    convenience init(existingWritableDatabaseURL: URL) throws {
        try self.init(databaseURL: existingWritableDatabaseURL, flags: SQLITE_OPEN_READWRITE)
        try self.enableForeignKeys()
    }

    convenience init(readOnlyDatabaseURL: URL) throws {
        try self.init(databaseURL: readOnlyDatabaseURL, flags: SQLITE_OPEN_READONLY)
    }

    private init(databaseURL: URL, flags: Int32) throws {
        self.databaseURL = databaseURL
        self.encoder = JSONEncoder()
        self.decoder = JSONDecoder()
        self.createdDefaultWorkspaceId = nil
        self.isClosed = false
        self.connection = try Self.openConnection(databaseURL: databaseURL, flags: flags)
        sqlite3_busy_timeout(self.connection, 5_000)
    }

    deinit {
        if self.isClosed == false {
            sqlite3_close_v2(self.connection)
        }
    }

    func close() throws {
        guard self.isClosed == false else {
            return
        }

        let closeResult = sqlite3_close_v2(self.connection)
        guard closeResult == SQLITE_OK else {
            throw LocalStoreError.database("Failed to close database connection: \(self.lastErrorMessage())")
        }

        self.isClosed = true
    }

    func encodeJsonString<T: Encodable>(value: T) throws -> String {
        let data = try self.encoder.encode(value)
        guard let json = String(data: data, encoding: .utf8) else {
            throw LocalStoreError.database("Failed to encode JSON payload")
        }

        return json
    }

    @discardableResult
    func execute(sql: String, values: [SQLiteValue]) throws -> Int {
        var statement: OpaquePointer?
        let prepareResult = sqlite3_prepare_v2(connection, sql, -1, &statement, nil)
        guard prepareResult == SQLITE_OK, let statement else {
            throw self.sqliteFailure(resultCode: prepareResult, context: "Failed to prepare statement")
        }
        defer {
            sqlite3_finalize(statement)
        }

        try self.bind(values: values, to: statement)
        let stepResult = sqlite3_step(statement)
        guard stepResult == SQLITE_DONE else {
            throw self.sqliteFailure(resultCode: stepResult, context: "Failed to execute statement")
        }

        return Int(sqlite3_changes(connection))
    }

    func query<T>(
        sql: String,
        values: [SQLiteValue],
        map: (OpaquePointer) throws -> T
    ) throws -> [T] {
        var statement: OpaquePointer?
        let prepareResult = sqlite3_prepare_v2(connection, sql, -1, &statement, nil)
        guard prepareResult == SQLITE_OK, let statement else {
            throw self.sqliteFailure(resultCode: prepareResult, context: "Failed to prepare query")
        }
        defer {
            sqlite3_finalize(statement)
        }

        try self.bind(values: values, to: statement)

        var rows: [T] = []
        while true {
            let stepResult = sqlite3_step(statement)
            if stepResult == SQLITE_ROW {
                rows.append(try map(statement))
                continue
            }

            if stepResult == SQLITE_DONE {
                break
            }

            throw self.sqliteFailure(resultCode: stepResult, context: "Failed to execute query")
        }

        return rows
    }

    func scalarInt(sql: String, values: [SQLiteValue]) throws -> Int {
        let results = try self.query(sql: sql, values: values) { statement in
            Int(Self.columnInt64(statement: statement, index: 0))
        }

        guard let value = results.first else {
            throw LocalStoreError.database("Expected an integer result for SQL query")
        }

        return value
    }

    func scalarText(sql: String, values: [SQLiteValue]) throws -> String {
        let results = try self.query(sql: sql, values: values) { statement in
            Self.columnText(statement: statement, index: 0)
        }

        guard let value = results.first else {
            throw LocalStoreError.database("Expected a text result for SQL query")
        }

        return value
    }

    func scalarOptionalText(sql: String, values: [SQLiteValue]) throws -> String? {
        let results = try self.query(sql: sql, values: values) { statement in
            Self.columnOptionalText(statement: statement, index: 0)
        }

        guard let value = results.first else {
            throw LocalStoreError.database("Expected an optional text result for SQL query")
        }

        return value
    }

    func inTransaction<T>(_ body: () throws -> T) throws -> T {
        try self.runTransaction(beginStatement: "BEGIN IMMEDIATE TRANSACTION", body)
    }

    func inReadTransaction<T>(_ body: () throws -> T) throws -> T {
        try self.runTransaction(beginStatement: "BEGIN DEFERRED TRANSACTION", body)
    }

    private func runTransaction<T>(
        beginStatement: String,
        _ body: () throws -> T
    ) throws -> T {
        guard let mutex = sqlite3_db_mutex(connection) else {
            throw LocalStoreError.database("Failed to begin transaction: SQLite connection mutex is unavailable")
        }
        sqlite3_mutex_enter(mutex)
        defer {
            sqlite3_mutex_leave(mutex)
        }

        let beginResult = sqlite3_exec(connection, beginStatement, nil, nil, nil)
        guard beginResult == SQLITE_OK else {
            throw self.sqliteFailure(resultCode: beginResult, context: "Failed to begin transaction")
        }

        do {
            let result = try body()
            let commitResult = sqlite3_exec(connection, "COMMIT TRANSACTION", nil, nil, nil)
            guard commitResult == SQLITE_OK else {
                throw self.sqliteFailure(resultCode: commitResult, context: "Failed to commit transaction")
            }
            return result
        } catch {
            if sqlite3_get_autocommit(connection) == 0 {
                sqlite3_exec(connection, "ROLLBACK TRANSACTION", nil, nil, nil)
            }
            throw error
        }
    }

    func resetForAccountDeletion() throws {
        let migrator = LocalDatabaseMigrator(core: self)
        try self.inTransaction {
            try migrator.resetLocalSchema()
        }
        try migrator.migrate()
        _ = try LocalDatabaseBootstrapper(core: self).ensureDefaultState()
        // `DatabaseCore` outlives the reset, so without this line the property would
        // keep reporting a creation for the workspace this reset just wiped and
        // recreated. Assigning `nil` keeps it meaning what it claims for the object's
        // whole lifetime. Only the genuine first creation during initialization may
        // leave it armed.
        self.createdDefaultWorkspaceId = nil
    }

    static func columnText(statement: OpaquePointer, index: Int32) -> String {
        guard let value = sqlite3_column_text(statement, index) else {
            return ""
        }

        return String(cString: value)
    }

    static func columnOptionalText(statement: OpaquePointer, index: Int32) -> String? {
        guard sqlite3_column_type(statement, index) != SQLITE_NULL else {
            return nil
        }

        return self.columnText(statement: statement, index: index)
    }

    static func columnInt64(statement: OpaquePointer, index: Int32) -> Int64 {
        sqlite3_column_int64(statement, index)
    }

    static func columnDouble(statement: OpaquePointer, index: Int32) -> Double {
        sqlite3_column_double(statement, index)
    }

    static func columnOptionalInt(statement: OpaquePointer, index: Int32) -> Int? {
        guard sqlite3_column_type(statement, index) != SQLITE_NULL else {
            return nil
        }

        return Int(self.columnInt64(statement: statement, index: index))
    }

    static func columnOptionalDouble(statement: OpaquePointer, index: Int32) -> Double? {
        guard sqlite3_column_type(statement, index) != SQLITE_NULL else {
            return nil
        }

        return sqlite3_column_double(statement, index)
    }

    func executeScript(sql: String, errorContext: String) throws {
        let resultCode = sqlite3_exec(connection, sql, nil, nil, nil)
        guard resultCode == SQLITE_OK else {
            throw self.sqliteFailure(resultCode: resultCode, context: errorContext)
        }
    }

    func tableExists(name: String) throws -> Bool {
        let rows = try self.query(
            sql: "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1",
            values: [.text(name)]
        ) { statement in
            Self.columnText(statement: statement, index: 0)
        }

        return rows.isEmpty == false
    }

    func columnExists(tableName: String, columnName: String) throws -> Bool {
        let columns = try self.query(
            sql: "PRAGMA table_info(\(tableName))",
            values: []
        ) { statement in
            Self.columnText(statement: statement, index: 1)
        }

        return columns.contains(columnName)
    }

    private static func defaultDatabaseURL() throws -> URL {
        guard let applicationSupportDirectory = FileManager.default.urls(
            for: .applicationSupportDirectory,
            in: .userDomainMask
        ).first else {
            throw LocalStoreError.database("Application Support directory is unavailable")
        }

        let databaseDirectory = applicationSupportDirectory.appendingPathComponent("Flashcards", isDirectory: true)
        try FileManager.default.createDirectory(
            at: databaseDirectory,
            withIntermediateDirectories: true,
            attributes: nil
        )

        return databaseDirectory.appendingPathComponent("flashcards.sqlite", isDirectory: false)
    }

    private static func openConnection(databaseURL: URL, flags: Int32) throws -> OpaquePointer {
        var connection: OpaquePointer?
        let resultCode = sqlite3_open_v2(databaseURL.path, &connection, flags | SQLITE_OPEN_FULLMUTEX, nil)

        guard resultCode == SQLITE_OK, let connection else {
            let message = connection.map { openConnection in
                String(cString: sqlite3_errmsg(openConnection))
            } ?? "Unknown SQLite open error"
            if let connection {
                sqlite3_close(connection)
            }
            throw LocalStoreError.database("Failed to open local database: \(message)")
        }

        return connection
    }

    private func enableForeignKeys() throws {
        try self.executeScript(
            sql: "PRAGMA foreign_keys = ON;",
            errorContext: "Failed to enable SQLite foreign keys"
        )
    }

    private func enableWriteAheadLogging() throws {
        let journalMode = try self.scalarText(sql: "PRAGMA journal_mode = WAL;", values: [])
        if journalMode.lowercased() != "wal" {
            throw LocalStoreError.database("Failed to enable SQLite WAL mode: received \(journalMode)")
        }
    }

    private func bind(values: [SQLiteValue], to statement: OpaquePointer) throws {
        for (offset, value) in values.enumerated() {
            let index = Int32(offset + 1)

            switch value {
            case .integer(let integer):
                guard sqlite3_bind_int64(statement, index, integer) == SQLITE_OK else {
                    throw LocalStoreError.database("Failed to bind integer parameter at index \(offset)")
                }
            case .real(let real):
                guard sqlite3_bind_double(statement, index, real) == SQLITE_OK else {
                    throw LocalStoreError.database("Failed to bind real parameter at index \(offset)")
                }
            case .text(let text):
                guard sqlite3_bind_text(statement, index, text, -1, sqliteTransient) == SQLITE_OK else {
                    throw LocalStoreError.database("Failed to bind text parameter at index \(offset)")
                }
            case .null:
                guard sqlite3_bind_null(statement, index) == SQLITE_OK else {
                    throw LocalStoreError.database("Failed to bind null parameter at index \(offset)")
                }
            }
        }
    }

    private func sqliteFailure(resultCode: Int32, context: String) -> LocalStoreError {
        let message = "\(context): \(self.lastErrorMessage())"
        if resultCode == SQLITE_FULL {
            return .storageFull(message)
        }

        return .database(message)
    }

    private func lastErrorMessage() -> String {
        String(cString: sqlite3_errmsg(connection))
    }
}
