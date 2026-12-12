import Foundation

private let reviewShortPlainWordLimit: Int = 4
private let reviewShortPlainVisibleCharacterLimit: Int = 48

func fitsReviewShortPlainLayout(trimmedText: String) -> Bool {
    guard trimmedText.contains("\n") == false, trimmedText.contains("\r") == false else {
        return false
    }

    let wordCount = trimmedText.split(whereSeparator: \.isWhitespace).count
    return (1...reviewShortPlainWordLimit).contains(wordCount) && trimmedText.count <= reviewShortPlainVisibleCharacterLimit
}
