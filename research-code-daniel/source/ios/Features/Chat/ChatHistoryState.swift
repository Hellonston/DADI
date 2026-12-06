enum ChatHistoryState: Equatable {
    case loading
    case ready
    case failed(String)
}
