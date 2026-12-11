import Foundation
import NotesKit

/// Shared disk/ZIP backing file source and directory/archive walker used by photo and Telegram importers.
enum ImportFileSource: Sendable {
    case disk(URL)
    case zip(ZipReader, ZipReader.Entry)

    struct WalkedFile: Sendable {
        let path: String
        let name: String
        let size: Int64
        let source: ImportFileSource
        let isStandalone: Bool
    }

    enum ImportError: LocalizedError, Sendable {
        case fileExceedsSizeLimit(name: String, maxBytes: Int)
        case unreadableZip(name: String, underlying: Error)

        var errorDescription: String? {
            switch self {
            case .fileExceedsSizeLimit(let name, _):
                return "\(name) exceeds the maximum supported size."
            case .unreadableZip(let name, let underlying):
                if let zipErr = underlying as? ZipError, let detail = zipErr.errorDescription {
                    return "Could not read ZIP archive \(name): \(detail)"
                }
                return "Could not read ZIP archive \(name)."
            }
        }
    }

    func read(maxBytes: Int = 256 * 1024 * 1024) throws -> Data {
        guard maxBytes >= 0 else { throw ZipError.entryExceedsSizeLimit }
        switch self {
        case .disk(let url):
            if let fileSize = try? url.resourceValues(forKeys: [.fileSizeKey]).fileSize, fileSize > maxBytes {
                throw ImportError.fileExceedsSizeLimit(name: url.lastPathComponent, maxBytes: maxBytes)
            }
            let data = try Data(contentsOf: url)
            if data.count > maxBytes {
                throw ImportError.fileExceedsSizeLimit(name: url.lastPathComponent, maxBytes: maxBytes)
            }
            return data
        case .zip(let reader, let entry):
            return try reader.read(entry, maxBytes: maxBytes)
        }
    }

    func readUTF8(maxBytes: Int = 4 * 1024 * 1024) -> String? {
        (try? read(maxBytes: maxBytes)).flatMap { String(data: $0, encoding: .utf8) }
    }

    static func normalizePath(_ path: String) -> String {
        path.replacingOccurrences(of: "\\", with: "/").trimmingCharacters(in: CharacterSet(charactersIn: "/"))
    }

    /// Walks folders, ZIPs, and files, throwing `ImportError` if a ZIP fails to open or `CancellationError` if cancelled;
    /// `uniqueRoots` disambiguates colliding paths.
    static func walk(
        urls: [URL],
        uniqueRoots: Bool = false,
        includeSizes: Bool = true,
        visit: (WalkedFile) -> Void
    ) throws {
        let fm = FileManager.default
        var usedRoots = Set<String>()

        func nextUniqueRoot(for url: URL) -> String {
            let raw = normalizePath(url.lastPathComponent).replacingOccurrences(of: "/", with: "_")
            let stem = raw.isEmpty ? "export" : raw
            var name = stem
            var n = 2
            while usedRoots.contains(name) {
                name = "\(stem) \(n)"
                n += 1
            }
            usedRoots.insert(name)
            return name
        }

        let dirKeys: [URLResourceKey] = includeSizes ? [.isRegularFileKey, .fileSizeKey] : [.isRegularFileKey]

        for url in urls {
            try Task.checkCancellation()
            let isDir = (try? url.resourceValues(forKeys: [.isDirectoryKey]).isDirectory) ?? false
            if isDir {
                let root = uniqueRoots ? nextUniqueRoot(for: url) : url.lastPathComponent
                let basePath = url.standardizedFileURL.resolvingSymlinksInPath().path
                let enumerator = fm.enumerator(at: url, includingPropertiesForKeys: dirKeys, options: [.skipsHiddenFiles])
                while let fileURL = enumerator?.nextObject() as? URL {
                    try Task.checkCancellation()
                    guard (try? fileURL.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile) == true else { continue }
                    let resolved = fileURL.standardizedFileURL.resolvingSymlinksInPath().path
                    let inner: String
                    if resolved.hasPrefix(basePath) {
                        inner = normalizePath(String(resolved.dropFirst(basePath.count)))
                    } else {
                        inner = normalizePath(fileURL.lastPathComponent)
                    }
                    let relPath: String
                    if uniqueRoots {
                        relPath = "\(root)/\(inner)"
                    } else {
                        relPath = inner.isEmpty ? fileURL.lastPathComponent : "\(root)/\(inner)"
                    }
                    let size: Int64 = includeSizes ? Int64((try? fileURL.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0) : 0
                    visit(WalkedFile(
                        path: relPath,
                        name: fileURL.lastPathComponent,
                        size: size,
                        source: .disk(fileURL),
                        isStandalone: false
                    ))
                }
            } else if url.pathExtension.lowercased() == "zip" {
                let reader: ZipReader
                do {
                    reader = try ZipReader(url: url)
                } catch {
                    throw ImportError.unreadableZip(name: url.lastPathComponent, underlying: error)
                }
                let root = uniqueRoots ? nextUniqueRoot(for: url) : nil
                for entry in reader.entries {
                    try Task.checkCancellation()
                    let entryPath = normalizePath(entry.path)
                    let relPath = root.map { "\($0)/\(entryPath)" } ?? entry.path
                    let name = PhotoImport.baseName(entry.path)
                    visit(WalkedFile(
                        path: relPath,
                        name: name,
                        size: Int64(clamping: entry.uncompressedSize),
                        source: .zip(reader, entry),
                        isStandalone: false
                    ))
                }
            } else {
                let size: Int64 = includeSizes ? Int64((try? url.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0) : 0
                visit(WalkedFile(
                    path: url.lastPathComponent,
                    name: url.lastPathComponent,
                    size: size,
                    source: .disk(url),
                    isStandalone: true
                ))
            }
        }
    }
}

struct SecurityScopedURLs: Sendable {
    private var active: [URL] = []

    mutating func acquire(_ urls: [URL]) {
        release()
        for url in urls where url.startAccessingSecurityScopedResource() {
            active.append(url)
        }
    }

    mutating func release() {
        for url in active { url.stopAccessingSecurityScopedResource() }
        active.removeAll()
    }
}
