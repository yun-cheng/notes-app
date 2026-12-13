import Foundation

/// Runs `work` off the caller's actor; cancelling the calling task cancels `work` too, so its
/// `Task.isCancelled` checks fire.
func runDetached<T: Sendable>(
    priority: TaskPriority? = nil,
    _ work: @escaping @Sendable () -> T
) async -> T {
    let task = Task.detached(priority: priority, operation: work)
    return await withTaskCancellationHandler {
        await task.value
    } onCancel: {
        task.cancel()
    }
}

func runDetached<T: Sendable>(
    priority: TaskPriority? = nil,
    _ work: @escaping @Sendable () throws -> T
) async throws -> T {
    let task = Task.detached(priority: priority, operation: work)
    return try await withTaskCancellationHandler {
        try await task.value
    } onCancel: {
        task.cancel()
    }
}
