import Foundation

enum ReviewReactionVariant: CaseIterable, Hashable, Sendable {
    case againSnail
    case againHedgehog
    case againGhost
    case againSprout
    case hardDragon
    case hardCrab
    case hardMole
    case hardYeti
    case goodCat
    case goodFrog
    case goodPenguin
    case goodFox
    case easyAxolotl
    case easyJackalope
    case easyMoth
    case easyPhoenix
    case fallbackCrownBounce

    var debugIdentifier: String {
        String(describing: self)
    }

    var animationDurationSeconds: Double {
        switch self {
        case .fallbackCrownBounce:
            return 1.65
        case .againSnail,
             .againGhost,
             .againSprout,
             .hardDragon,
             .hardCrab,
             .hardYeti,
             .goodCat,
             .goodFrog,
             .goodPenguin,
             .easyAxolotl,
             .easyMoth,
             .easyPhoenix:
            return 2.00
        case .hardMole,
             .goodFox,
             .easyJackalope:
            return 2.20
        case .againHedgehog:
            return 2.40
        }
    }

    var cleanupDelayNanoseconds: UInt64 {
        let cleanupDelaySeconds = self.animationDurationSeconds + 0.08
        return UInt64(cleanupDelaySeconds * 1_000_000_000)
    }
}
