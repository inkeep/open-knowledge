import Darwin
import Foundation

public final class ControlSocket {
  public typealias AskHandler = (_ kind: String, _ params: [String: Any]) -> Any?

  private let fd: Int32
  private let queue = DispatchQueue(label: "ok.menubar.control")
  private var source: DispatchSourceRead?
  private var buffer = LineBuffer()
  private var nextId = 1
  private var closed = false
  private var pending: [Int: (Result<Any?, Error>) -> Void] = [:]
  public var onEvent: ((String, [String: Any]) -> Void)?
  public var onAsk: AskHandler?
  public var onClose: (() -> Void)?
  public private(set) var hello: [String: Any] = [:]

  public struct Failure: Error, CustomStringConvertible {
    public let description: String
    public let code: String?
    public let accepts: AcceptedRange
    public let client: String?

    public init(description: String, code: String? = nil, accepts: AcceptedRange = .absent, client: String? = nil) {
      self.description = description
      self.code = code
      self.accepts = accepts
      self.client = client
    }

    func sent(by client: String) -> Failure {
      Failure(description: description, code: code, accepts: accepts, client: client)
    }
  }

  public enum GreetFailure: Equatable {
    case newerHost(String)
    case unverified(String)
    case lost(String)

    public init(_ error: Error) {
      if let failure = error as? Failure, failure.code == "conflict" {
        self = .unverified(failure.description)
        return
      }
      guard let failure = error as? Failure, failure.code == "unsupported" else {
        self = .lost(String(describing: error))
        return
      }
      let ours = Wire.protocolVersion
      let hello = "the hello this menu bar sent (client \(failure.client ?? "unknown"), control protocol \(ours))"
      switch failure.accepts {
      case .absent:
        self = .unverified("it refused \(hello) and sent no protocol range")
      case .unreadable:
        self = .unverified("it refused \(hello) with a protocol range this menu bar cannot read")
      case .range(let accepts):
        let range = "control protocols \(accepts.lowerBound) through \(accepts.upperBound)"
        if accepts.lowerBound > ours {
          self = .newerHost("it is newer than this menu bar: it accepts \(range), and this menu bar uses \(ours)")
        } else if accepts.upperBound < ours {
          self = .unverified("it is older than this menu bar: it accepts \(range), and this menu bar uses \(ours)")
        } else {
          self = .unverified("it accepts \(range), including this menu bar's \(ours), yet refused \(hello)")
        }
      }
    }

    public var owner: GatewayOwner? {
      switch self {
      case .newerHost: return .versionMismatch
      case .unverified: return .unverified
      case .lost: return nil
      }
    }
  }

  public init(path: String) throws {
    fd = socket(AF_UNIX, SOCK_STREAM, 0)
    guard fd >= 0 else { throw Failure(description: "socket() failed") }
    var noSigPipe: Int32 = 1
    guard setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &noSigPipe, socklen_t(MemoryLayout<Int32>.size)) == 0 else {
      Darwin.close(fd)
      throw Failure(description: "setsockopt(SO_NOSIGPIPE) failed")
    }
    var address = sockaddr_un()
    address.sun_family = sa_family_t(AF_UNIX)
    let bytes = Array(path.utf8)
    guard bytes.count < MemoryLayout.size(ofValue: address.sun_path) else {
      Darwin.close(fd)
      throw Failure(description: "socket path too long")
    }
    withUnsafeMutableBytes(of: &address.sun_path) { raw in
      for (index, byte) in bytes.enumerated() { raw[index] = byte }
    }
    let length = socklen_t(MemoryLayout<sockaddr_un>.size)
    let connected = withUnsafePointer(to: &address) {
      $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { connect(fd, $0, length) }
    }
    guard connected == 0 else {
      Darwin.close(fd)
      throw Failure(description: "connect() failed: \(errno)")
    }
    var peerUser: uid_t = 0
    var peerGroup: gid_t = 0
    guard getpeereid(fd, &peerUser, &peerGroup) == 0, peerUser == getuid() else {
      Darwin.close(fd)
      throw Failure(description: "the control socket is not owned by this user")
    }
    let read = DispatchSource.makeReadSource(fileDescriptor: fd, queue: queue)
    read.setEventHandler { [weak self] in self?.drain() }
    read.setCancelHandler { [fd] in Darwin.close(fd) }
    source = read
    read.resume()
  }

  public func greet(
    client: String, version: String? = nil, holding: Bool = false,
    accepts: @escaping ([String: Any]) -> Bool = { _ in true },
    completion: @escaping (Result<[String: Any], Error>) -> Void
  ) {
    send(kind: "hello", params: Wire.helloParams(client: client, version: version)) { [weak self] result in
      switch result {
      case .success(let value):
        let hello = value as? [String: Any] ?? [:]
        guard accepts(hello) else {
          completion(.failure(Failure(description: "The running host belongs to another installation or server.", code: "conflict")))
          return
        }
        self?.hello = hello
        if holding { self?.send(kind: Wire.holdRequest) }
        completion(.success(hello))
      case .failure(let error):
        completion(.failure((error as? Failure)?.sent(by: client) ?? error))
      }
    }
  }

  public func send(
    kind: String, params: [String: Any] = [:], completion: ((Result<Any?, Error>) -> Void)? = nil
  ) {
    queue.async {
      let id = self.nextId
      self.nextId += 1
      guard let data = Wire.request(id: id, kind: kind, params: params) else {
        completion?(.failure(Failure(description: "unencodable request")))
        return
      }
      guard self.write(data) else {
        completion?(.failure(Failure(description: "could not write to the control socket: \(errno)")))
        return
      }
      if let completion { self.pending[id] = completion }
    }
  }

  public func close() {
    queue.async {
      self.closed = true
      self.source?.cancel()
    }
  }

  private func write(_ data: Data) -> Bool {
    if closed { return false }
    return data.withUnsafeBytes { raw in
      var offset = 0
      while offset < raw.count {
        let written = Darwin.write(fd, raw.baseAddress!.advanced(by: offset), raw.count - offset)
        if written < 0 && errno == EINTR { continue }
        if written <= 0 { return false }
        offset += written
      }
      return true
    }
  }

  private func drain() {
    var chunk = [UInt8](repeating: 0, count: 65536)
    let count = Darwin.read(fd, &chunk, chunk.count)
    if count <= 0 {
      closed = true
      source?.cancel()
      let waiting = pending
      pending.removeAll()
      for (_, completion) in waiting { completion(.failure(Failure(description: "closed"))) }
      DispatchQueue.main.async { self.onClose?() }
      return
    }
    for line in buffer.append(Data(chunk[0..<count])) {
      guard let message = Wire.decode(line) else { continue }
      switch message {
      case .reply(let id, let ok, let result, let error, let code, let accepts):
        let completion = pending.removeValue(forKey: id)
        completion?(
          ok ? .success(result) : .failure(Failure(description: error ?? "failed", code: code, accepts: accepts)))
      case .event(let topic, let body):
        DispatchQueue.main.async { self.onEvent?(topic, body) }
      case .ask(let id, let kind, let params):
        DispatchQueue.main.async {
          let answer = self.onAsk?(kind, params)
          self.queue.async { if let data = Wire.reply(to: id, result: answer) { _ = self.write(data) } }
        }
      }
    }
  }
}
