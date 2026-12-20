import Foundation

struct ReviewQuerySQL {
    let clause: String
    let values: [SQLiteValue]
    var queueIndexes: (recentDue: String, due: String, new: String)?
}

struct CardStore {
    let core: DatabaseCore
}
