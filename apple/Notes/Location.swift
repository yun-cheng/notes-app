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

    /// `named` asks Apple what the place is called too; a map only needs where it is.
    func fetch(named: Bool = true) async throws -> CardLocation {
        guard continuation == nil else { throw FetchError.busy }
        let status = manager.authorizationStatus
        if status == .denied || status == .restricted { throw FetchError.denied }
        naming = named
        return try await withCheckedThrowingContinuation { cont in
            self.continuation = cont
            if status == .notDetermined {
                manager.requestWhenInUseAuthorization()
            } else {
                manager.requestLocation()
            }
        }
    }

    nonisolated func locationManagerDidChangeAuthorization(_ manager: CLLocationManager) {
        let status = manager.authorizationStatus
        Task { @MainActor in
            guard let cont = continuation else { return }
            switch status {
            case .denied, .restricted:
                continuation = nil
                cont.resume(throwing: FetchError.denied)
            case .authorizedAlways, .authorizedWhenInUse:
                self.manager.requestLocation()
            default:
                break
            }
        }
    }

    nonisolated func locationManager(_ manager: CLLocationManager, didUpdateLocations locations: [CLLocation]) {
        guard let loc = locations.last else { return }
        Task { @MainActor in
            guard let cont = continuation else { return }
            continuation = nil
            let lat = (loc.coordinate.latitude * 1_000_000).rounded() / 1_000_000
            let lng = (loc.coordinate.longitude * 1_000_000).rounded() / 1_000_000
            let label = naming ? await Self.reverseLabel(loc) : nil
            cont.resume(returning: CardLocation(lat: lat, lng: lng, label: label))
        }
    }

    nonisolated func locationManager(_ manager: CLLocationManager, didFailWithError error: Error) {
        Task { @MainActor in
            guard let cont = continuation else { return }
            continuation = nil
            cont.resume(throwing: FetchError.failed)
        }
    }

    /// Best-effort place label, giving up quickly if offline so coordinates are returned immediately.
    private static func reverseLabel(_ location: CLLocation) async -> String? {
        await withTaskGroup(of: String?.self) { group in
            group.addTask {
                guard let place = try? await CLGeocoder().reverseGeocodeLocation(location).first else { return nil }
                let parts = [place.name, place.locality, place.country].compactMap { $0?.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
                var unique: [String] = []
                for p in parts where !unique.contains(p) { unique.append(p) }
                return unique.isEmpty ? nil : unique.prefix(2).joined(separator: ", ")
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
