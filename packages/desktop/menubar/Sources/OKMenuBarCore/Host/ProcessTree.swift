import Darwin

public enum ProcessTree {
  public static func isRunning(_ pid: pid_t) -> Bool {
    guard pid > 1, let info = info(pid) else { return false }
    return info.kp_proc.p_pid == pid
  }

  public static func startedAtMs(_ pid: pid_t) -> Int? {
    guard let info = info(pid) else { return nil }
    return Int(info.kp_proc.p_un.__p_starttime.tv_sec) * 1000
  }

  public static func parent(of pid: pid_t) -> pid_t? {
    guard let info = info(pid) else { return nil }
    let parent = info.kp_eproc.e_ppid
    return parent > 1 ? parent : nil
  }

  public static func ancestors(of pid: pid_t, limit: Int = 32) -> [pid_t] {
    var chain: [pid_t] = [pid]
    var current = pid
    while chain.count < limit, let next = parent(of: current) {
      chain.append(next)
      current = next
    }
    return chain
  }

  private static func info(_ pid: pid_t) -> kinfo_proc? {
    var info = kinfo_proc()
    var size = MemoryLayout<kinfo_proc>.stride
    var name: [Int32] = [CTL_KERN, KERN_PROC, KERN_PROC_PID, pid]
    guard sysctl(&name, 4, &info, &size, nil, 0) == 0, size > 0 else { return nil }
    return info
  }
}
