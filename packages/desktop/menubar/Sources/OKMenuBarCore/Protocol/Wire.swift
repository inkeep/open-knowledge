import Foundation

public enum AcceptedRange: Equatable {
  case absent
  case unreadable
  case range(ClosedRange<Int>)
}

public enum Incoming {
  case reply(id: Int, ok: Bool, result: Any?, error: String?, code: String?, accepts: AcceptedRange)
  case event(topic: String, body: [String: Any])
  case ask(id: String, kind: String, params: [String: Any])
}

public enum OSSService: Equatable {
  case device
  case configured(String)

  public init?(hello: [String: Any]) {
    guard let service = hello["service"] as? [String: String] else { return nil }
    if service == ["kind": "device"] {
      self = .device
    } else {
      guard service.count == 2, service["kind"] == "configured", let server = service["server"],
        Wire.origin(server) == server else { return nil }
      self = .configured(server)
    }
  }
}

public enum Wire {
  public static let protocolVersion = 4
  public static let holdRequest = "hold"

  static func origin(_ value: String) -> String? {
    guard let url = URL(string: value), let scheme = url.scheme?.lowercased(),
      ["http", "https"].contains(scheme), let host = url.host?.lowercased(), !host.isEmpty
    else { return nil }
    var origin = scheme + "://" + host
    if let port = url.port, port != (scheme == "http" ? 80 : 443) {
      guard (1...65535).contains(port) else { return nil }
      origin += ":" + String(port)
    }
    return origin
  }

  public static func acceptsOSS(_ hello: [String: Any], buildId: String, expected: OSSService?) -> Bool {
    guard hello["slot"] as? String == "oss", hello["buildId"] as? String == buildId,
      hello["host"] as? String == "app", let instance = hello["instance"] as? String, !instance.isEmpty,
      let pid = HostState.jsonInteger(hello["pid"]), pid > 1,
      let port = HostState.jsonInteger(hello["port"]), (1...65535).contains(port),
      let service = OSSService(hello: hello)
    else { return false }
    return expected == nil || expected == service
  }

  public static func encode(_ object: [String: Any]) -> Data? {
    guard JSONSerialization.isValidJSONObject(object),
      var data = try? JSONSerialization.data(withJSONObject: object)
    else { return nil }
    data.append(0x0A)
    return data
  }

  public static func request(id: Int, kind: String, params: [String: Any] = [:]) -> Data? {
    encode(["id": id, "kind": kind, "params": params])
  }

  public static func helloParams(client: String, version: String?) -> [String: Any] {
    var params: [String: Any] = ["protocol": protocolVersion, "client": client]
    if let version { params["version"] = version }
    return params
  }

  public static func reply(to ask: String, result: Any?) -> Data? {
    encode(["replyTo": ask, "result": result ?? NSNull()])
  }

  public static func decode(_ line: Data) -> Incoming? {
    guard let object = try? JSONSerialization.jsonObject(with: line) as? [String: Any] else {
      return nil
    }
    if let topic = object["topic"] as? String {
      guard let body = object["event"] as? [String: Any] else { return nil }
      return .event(topic: topic, body: body)
    }
    if let ask = object["ask"] as? String, let kind = object["kind"] as? String {
      return .ask(id: ask, kind: kind, params: object["params"] as? [String: Any] ?? [:])
    }
    if let id = object["id"] as? Int {
      let ok = object["ok"] as? Bool ?? false
      let error = object["error"] as? [String: Any]
      return .reply(
        id: id, ok: ok, result: object["result"], error: error?["message"] as? String, code: error?["code"] as? String,
        accepts: protocolRange(error?["accepts"]))
    }
    return nil
  }

  static func protocolRange(_ value: Any?) -> AcceptedRange {
    guard let value else { return .absent }
    guard let range = value as? [String: Any], let min = HostState.jsonInteger(range["min"]),
      let max = HostState.jsonInteger(range["max"]), min <= max
    else { return .unreadable }
    return .range(min...max)
  }
}

public struct LineBuffer {
  private var pending = Data()

  public init() {}

  public mutating func append(_ chunk: Data) -> [Data] {
    pending.append(chunk)
    var lines: [Data] = []
    while let newline = pending.firstIndex(of: 0x0A) {
      let line = pending[pending.startIndex..<newline]
      if !line.isEmpty { lines.append(Data(line)) }
      pending = Data(pending[pending.index(after: newline)...])
    }
    return lines
  }
}
