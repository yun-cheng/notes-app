import CoreLocation
import Foundation
import NotesKit

/// Fetches the device's current location on demand (works offline with GPS/OS coordinates, adding a place name when
/// reverse geocoding succeeds quickly).
@MainActor
final class LocationFetcher: NSObject, CLLocationManagerDelegate {
    static let shared = LocationFetcher()
    private let manager = CLLocationManager()
    private var naming = true
    private var continuation: CheckedContinuation<CardLocation, Error>?
    private var timeoutTask: Task<Void, Never>?
    private var activeToken: UInt64 = 0

    enum FetchError: LocalizedError {
        case denied
        case busy
        case failed

        var errorDescription: String? {
            switch self {
            case .denied: "Location access is turned off. Allow it in Settings."
            case .busy: "Already getting your location."
            case .failed: "Could not determine your current location."
            }
        }
    }

    override init() {
        super.init()
        manager.delegate = self
        manager.desiredAccuracy = kCLLocationAccuracyHundredMeters
    }

    private func finish(token: UInt64, with result: Result<CardLocation, Error>) {
        guard token == activeToken, let cont = continuation else { return }
        continuation = nil
        timeoutTask?.cancel()
        timeoutTask = nil
        manager.stopUpdatingLocation()
        cont.resume(with: result)
    }

    /// `named` asks Apple what the place is called too; pass `false` for encrypted/private/hidden spaces or maps.
    func fetch(named: Bool = true) async throws -> CardLocation {
        guard continuation == nil else { throw FetchError.busy }
        let status = manager.authorizationStatus
        if status == .denied || status == .restricted { throw FetchError.denied }
        naming = named
        activeToken &+= 1
        let token = activeToken
        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { cont in
                self.continuation = cont
                self.timeoutTask?.cancel()
                self.timeoutTask = Task { @MainActor [weak self] in
                    try? await Task.sleep(for: .seconds(15))
                    guard !Task.isCancelled else { return }
                    self?.finish(token: token, with: .failure(FetchError.failed))
                }
                if status == .notDetermined {
                    manager.requestWhenInUseAuthorization()
                } else {
                    manager.requestLocation()
                }
            }
        } onCancel: {
            Task { @MainActor [weak self] in
                self?.finish(token: token, with: .failure(CancellationError()))
            }
        }
    }

    nonisolated func locationManagerDidChangeAuthorization(_ manager: CLLocationManager) {
        let status = manager.authorizationStatus
        Task { @MainActor in
            let token = activeToken
            guard continuation != nil else { return }
            switch status {
            case .denied, .restricted:
                finish(token: token, with: .failure(FetchError.denied))
            case .authorizedAlways, .authorizedWhenInUse:
                self.manager.requestLocation()
            default:
                break
            }
        }
    }

    nonisolated func locationManager(_ manager: CLLocationManager, didUpdateLocations locations: [CLLocation]) {
        guard let loc = locations.last(where: { $0.horizontalAccuracy >= 0 && CLLocationCoordinate2DIsValid($0.coordinate) }) else { return }
        Task { @MainActor in
            let token = activeToken
            guard let cont = continuation else { return }
            continuation = nil
            timeoutTask?.cancel()
            timeoutTask = nil
            let shouldName = naming
            let lat = (loc.coordinate.latitude * 1_000_000).rounded() / 1_000_000
            let lng = (loc.coordinate.longitude * 1_000_000).rounded() / 1_000_000
            let label = shouldName ? await Self.reverseLabel(loc) : nil
            if token == activeToken {
                cont.resume(returning: CardLocation(lat: lat, lng: lng, label: label))
            } else {
                cont.resume(throwing: CancellationError())
            }
        }
    }

    nonisolated func locationManager(_ manager: CLLocationManager, didFailWithError error: Error) {
        Task { @MainActor in
            finish(token: activeToken, with: .failure(FetchError.failed))
        }
    }

    private final class SendableGeocoder: @unchecked Sendable {
        let geocoder = CLGeocoder()
    }

    /// Best-effort place label, cancelling `CLGeocoder` immediately if the 2s deadline fires.
    private static func reverseLabel(_ location: CLLocation) async -> String? {
        return await withTaskGroup(of: String?.self) { group in
            group.addTask {
                let box = SendableGeocoder()
                return await withTaskCancellationHandler {
                    guard let place = try? await box.geocoder.reverseGeocodeLocation(location).first else { return nil }
                    let parts = [place.name, place.locality, place.country].compactMap { $0?.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
                    var unique: [String] = []
                    for p in parts where !unique.contains(p) { unique.append(p) }
                    return unique.isEmpty ? nil : unique.prefix(2).joined(separator: ", ")
                } onCancel: {
                    box.geocoder.cancelGeocode()
                }
            }
            group.addTask {
                try? await Task.sleep(for: .seconds(2))
                return nil
            }
            let first = await group.next() ?? nil
            group.cancelAll()
            return first
        }
    }
}
