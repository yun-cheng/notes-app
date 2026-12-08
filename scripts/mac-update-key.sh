#!/bin/zsh
# Makes the key the Mac app's updates are signed with and gives it to the GitHub workflow that publishes releases.
# Run it yourself, once. It never shows the key: the private half goes to a file only you can read and to GitHub's
# secrets. Run again, it uses the same key.
set -euo pipefail

KEY=~/notes-app-mac-update.key
cd "$(dirname "$0")/.."
gh auth status >/dev/null

# A new key over the one GitHub has would leave every installed app unable to update.
if [[ ! -e $KEY ]] && gh variable list | grep -q MAC_UPDATE_PUBLIC_KEY; then
  echo "GitHub already has an update key, and $KEY isn't here. Put it back from your backup. Releases go on working without it."
  echo "To start over with a new key, delete the MAC_UPDATE_PUBLIC_KEY variable on GitHub first; everyone then installs the next version by hand."
  exit 1
fi

# Keeps the private half in the file and prints the public one.
public=$(swift - "$KEY" <<'SWIFT'
import CryptoKit
import Foundation

let file = URL(filePath: CommandLine.arguments[1])
if !FileManager.default.fileExists(atPath: file.path) {
    let made = Curve25519.Signing.PrivateKey().rawRepresentation.base64EncodedData()
    guard FileManager.default.createFile(atPath: file.path, contents: made, attributes: [.posixPermissions: 0o600]) else { exit(1) }
}
guard let kept = Data(base64Encoded: try Data(contentsOf: file), options: .ignoreUnknownCharacters) else { exit(1) }
print(try Curve25519.Signing.PrivateKey(rawRepresentation: kept).publicKey.rawRepresentation.base64EncodedString())
SWIFT
)

gh secret set MAC_UPDATE_KEY < "$KEY"
gh variable set MAC_UPDATE_PUBLIC_KEY --body "$public"
echo "Done. The next Mac release can update itself from then on."
echo "Back up $KEY: GitHub signs releases with its own copy, but can't give it back if that's ever lost."
