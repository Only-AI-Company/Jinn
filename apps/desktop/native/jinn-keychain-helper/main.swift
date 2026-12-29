import CryptoKit
import Foundation
import LocalAuthentication
import Security

struct Request: Decodable {
  let operation: String
  let value: String
  let allowUserInteraction: Bool?
}

struct Response: Encodable {
  let value: String
}

let service = "com.jinn.engine.vault"
let account = "dek-kek-v1"
// Both hosts use the same Keychain item and vault format. Each helper build
// accepts only its own signed application identifier and matching Apple Team.
#if JINN_DEVELOPMENT_HOST
let expectedCallerIdentifier = "com.jinn.desktop.development"
#else
let expectedCallerIdentifier = "com.jinn.desktop"
#endif

func signingInformation(_ code: SecCode) throws -> [String: Any] {
  var staticCode: SecStaticCode?
  let staticStatus = SecCodeCopyStaticCode(code, SecCSFlags(), &staticCode)
  guard staticStatus == errSecSuccess, let staticCode else {
    throw NSError(domain: NSOSStatusErrorDomain, code: Int(staticStatus))
  }
  var information: CFDictionary?
  // TeamIdentifier is signing information, not part of the default result.
  let status = SecCodeCopySigningInformation(staticCode, SecCSFlags(rawValue: kSecCSSigningInformation), &information)
  guard status == errSecSuccess, let dictionary = information as? [String: Any] else {
    throw NSError(domain: NSOSStatusErrorDomain, code: Int(status))
  }
  return dictionary
}

func verifyCallerTeam() throws {
  var ownCode: SecCode?
  guard SecCodeCopySelf(SecCSFlags(), &ownCode) == errSecSuccess, let ownCode else {
    throw NSError(domain: "JinnKeychainHelper", code: 1)
  }
  let ownInformation = try signingInformation(ownCode)
  guard let ownTeam = ownInformation[kSecCodeInfoTeamIdentifier as String] as? String, !ownTeam.isEmpty else {
    throw NSError(domain: "JinnKeychainHelper", code: 2)
  }

  var pid = getppid()
  guard let pidNumber = CFNumberCreate(kCFAllocatorDefault, .intType, &pid) else {
    throw NSError(domain: "JinnKeychainHelper", code: 9)
  }
  let attributes = [kSecGuestAttributePid: pidNumber] as CFDictionary
  var callerCode: SecCode?
  guard SecCodeCopyGuestWithAttributes(nil, attributes, SecCSFlags(), &callerCode) == errSecSuccess,
        let callerCode,
        SecCodeCheckValidity(callerCode, SecCSFlags(), nil) == errSecSuccess else {
    throw NSError(domain: "JinnKeychainHelper", code: 3)
  }
  let callerInformation = try signingInformation(callerCode)
  guard let callerTeam = callerInformation[kSecCodeInfoTeamIdentifier as String] as? String,
        callerTeam == ownTeam else {
    throw NSError(domain: "JinnKeychainHelper", code: 4)
  }
  guard let callerIdentifier = callerInformation[kSecCodeInfoIdentifier as String] as? String,
        callerIdentifier == expectedCallerIdentifier else {
    throw NSError(domain: "JinnKeychainHelper", code: 11)
  }
}

func noInteractionContext() -> LAContext {
  let context = LAContext()
  context.interactionNotAllowed = true
  return context
}

func keyEncryptionKey(createIfMissing: Bool, allowUserInteraction: Bool) throws -> SymmetricKey {
  // File-based macOS login Keychain ignores LAContext.interactionNotAllowed for ACL prompts;
  // SecKeychainSetUserInteractionAllowed is required to keep silent startup strictly non-interactive.
  _ = SecKeychainSetUserInteractionAllowed(allowUserInteraction)
  var query: [String: Any] = [
    kSecClass as String: kSecClassGenericPassword,
    kSecAttrService as String: service,
    kSecAttrAccount as String: account,
    kSecReturnData as String: true,
    kSecMatchLimit as String: kSecMatchLimitOne,
  ]
  if !allowUserInteraction {
    query[kSecUseAuthenticationContext as String] = noInteractionContext()
  }
  var result: CFTypeRef?
  let status = SecItemCopyMatching(query as CFDictionary, &result)
  if status == errSecSuccess {
    guard let data = result as? Data, data.count == 32 else {
      throw NSError(domain: "JinnKeychainHelper", code: 12)
    }
    return SymmetricKey(data: data)
  }
  // Unwrap must never create a replacement KEK for an existing encrypted vault.
  guard status == errSecItemNotFound, createIfMissing else {
    throw NSError(domain: NSOSStatusErrorDomain, code: Int(status))
  }

  let keyData = Data((0..<32).map { _ in UInt8.random(in: 0...255) })
  let item: [String: Any] = [
    kSecClass as String: kSecClassGenericPassword,
    kSecAttrService as String: service,
    kSecAttrAccount as String: account,
    kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
    kSecValueData as String: keyData,
  ]
  let addStatus = SecItemAdd(item as CFDictionary, nil)
  if addStatus == errSecDuplicateItem {
    return try keyEncryptionKey(createIfMissing: false, allowUserInteraction: allowUserInteraction)
  }
  guard addStatus == errSecSuccess else { throw NSError(domain: NSOSStatusErrorDomain, code: Int(addStatus)) }
  return SymmetricKey(data: keyData)
}

var phase = "caller"
do {
  try verifyCallerTeam()
  phase = "request"
  let input = FileHandle.standardInput.readDataToEndOfFile()
  guard input.count <= 64 * 1024 else { throw NSError(domain: "JinnKeychainHelper", code: 5) }
  let request = try JSONDecoder().decode(Request.self, from: input)
  let value = Data(base64Encoded: request.value) ?? Data()
  guard (request.operation == "wrap" && value.count == 32) ||
        (request.operation == "unwrap" && value.count == 60) else {
    throw NSError(domain: "JinnKeychainHelper", code: 6)
  }
  phase = "keychain"
  let key = try keyEncryptionKey(
    createIfMissing: request.operation == "wrap",
    allowUserInteraction: request.allowUserInteraction ?? false,
  )
  phase = "crypto"
  let output: Data
  switch request.operation {
  case "wrap":
    guard value.count == 32 else { throw NSError(domain: "JinnKeychainHelper", code: 6) }
    guard let combined = try AES.GCM.seal(value, using: key).combined else {
      throw NSError(domain: "JinnKeychainHelper", code: 10)
    }
    output = combined
  case "unwrap":
    let sealedBox = try AES.GCM.SealedBox(combined: value)
    output = try AES.GCM.open(sealedBox, using: key)
    guard output.count == 32 else { throw NSError(domain: "JinnKeychainHelper", code: 7) }
  default:
    throw NSError(domain: "JinnKeychainHelper", code: 8)
  }
  let response = try JSONEncoder().encode(Response(value: output.base64EncodedString()))
  FileHandle.standardOutput.write(response)
} catch {
  let failure = error as NSError
  let status = failure.domain == NSOSStatusErrorDomain || failure.domain == "JinnKeychainHelper" ? failure.code : 0
  FileHandle.standardError.write(Data("JINN_KEYCHAIN_FAILURE \(phase) \(status)\n".utf8))
  exit(1)
}
